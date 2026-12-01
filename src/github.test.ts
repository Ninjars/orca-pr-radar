import { assert, test } from 'orca/testing'
import { answer, checks, comments, prNode, reviewed } from '../fixtures/samples.ts'
import { parsePage, parseTargets, pullRequestOf, searchesFor } from './github.ts'

test('reads a node into a PullRequest', () => {
  const pr = pullRequestOf(
    prNode('acme/api#482', {
      title: 'Fix the retry delay',
      isDraft: true,
      updatedAt: '2026-11-24T00:00:00Z',
      mergeable: 'CONFLICTING',
      reviewDecision: 'CHANGES_REQUESTED',
      reviewRequests: {
        totalCount: 5,
        nodes: [
          { requestedReviewer: { __typename: 'User', login: 'kato' } },
          { requestedReviewer: { __typename: 'User', login: 'kato' } },
          { requestedReviewer: { __typename: 'Team', name: 'kato' } },
          { requestedReviewer: { __typename: 'Bot', login: 'copilot' } },
          { requestedReviewer: null },
        ],
      },
      latestOpinionatedReviews: reviewed('sato', 'CHANGES_REQUESTED'),
      latestReviews: reviewed('bot', 'COMMENTED', 'Bot'),
      reviewThreads: {
        totalCount: 2,
        nodes: [
          {
            isResolved: false,
            first: { nodes: [{ author: { login: 'sato' } }] },
            last: {
              nodes: [
                { createdAt: '2026-11-23T00:00:00Z', author: { __typename: 'User', login: 'me' } },
              ],
            },
          },
          { isResolved: true },
        ],
      },
      comments: comments(['kato', '2026-11-22T00:00:00Z']),
      viewerLatestReview: { state: 'APPROVED', submittedAt: '2026-11-21T00:00:00Z' },
      commits: {
        nodes: [
          {
            commit: {
              committedDate: '2026-11-20T00:00:00Z',
              statusCheckRollup: { state: 'ERROR' },
            },
          },
        ],
      },
    }),
  )
  assert.deepEqual(pr as unknown, {
    id: 'PR_acme/api#482',
    number: 482,
    url: 'https://github.com/acme/api/pull/482',
    title: 'Fix the retry delay',
    owner: 'acme',
    repo: 'api',
    draft: true,
    branch: 'api-482',
    updatedAt: Date.parse('2026-11-24T00:00:00Z'),
    author: 'me',
    mergeable: 'conflict',
    checks: 'failed',
    decision: 'changes',
    requested: [
      { name: 'kato', kind: 'user' },
      { name: 'kato', kind: 'team' },
      { name: 'copilot', kind: 'bot' },
      { name: null, kind: 'team' },
    ],
    opinions: [{ login: 'sato', bot: false, state: 'changes', at: 0 }],
    latest: [{ login: 'bot', bot: true, state: 'commented', at: 0 }],
    unresolved: 1,
    moreUnresolved: false,
    viewerReview: 'approved',
    viewerReviewedAt: Date.parse('2026-11-21T00:00:00Z'),
    lastCommitAt: Date.parse('2026-11-20T00:00:00Z'),
    comments: [{ login: 'kato', bot: false, at: Date.parse('2026-11-22T00:00:00Z') }],
    threads: [
      {
        resolved: false,
        starter: 'sato',
        last: { login: 'me', bot: false, at: Date.parse('2026-11-23T00:00:00Z') },
      },
      { resolved: true, starter: null, last: null },
    ],
    incomplete: false,
  })
})

test('reads the check rollup', () => {
  const of = (state: string | null) => pullRequestOf(prNode('a/b#1', { commits: checks(state) }))
  assert.equal(of('SUCCESS')?.checks, 'passed')
  assert.equal(of('FAILURE')?.checks, 'failed')
  assert.equal(of('PENDING')?.checks, 'running')
  assert.equal(of('EXPECTED')?.checks, 'running')
  assert.equal(of(null)?.checks, 'none')
})

test('missing fields are not read as empty', () => {
  const pr = pullRequestOf({
    id: 'x',
    number: 1,
    url: 'https://github.com/a/b/pull/1',
    updatedAt: '2026-11-24T00:00:00Z',
    author: null,
    repository: { name: 'b', owner: { login: 'a' } },
    latestReviews: { nodes: [{ state: 'COMMENTED', author: null }, { state: 'PENDING' }, null] },
  })
  assert.equal(pr?.author, null)
  assert.equal(pr?.mergeable, 'unknown')
  assert.deepEqual(pr?.requested, [])
  assert.equal(pr?.incomplete, true)
  assert.deepEqual(pr?.latest as unknown, [
    { login: 'ghost', bot: false, state: 'commented', at: 0 },
  ])
})

test('a connection cut off at its limit is incomplete', () => {
  const cut = { totalCount: 51, nodes: [] }
  const of = (overrides: Record<string, unknown>) => pullRequestOf(prNode('a/b#1', overrides))
  assert.equal(of({})?.incomplete, false)
  assert.equal(of({ reviewRequests: cut })?.incomplete, true)
  assert.equal(of({ latestOpinionatedReviews: cut })?.incomplete, true)
  assert.equal(of({ latestReviews: cut })?.incomplete, true)
  assert.equal(of({ reviewThreads: cut })?.incomplete, false)
  assert.equal(of({ reviewThreads: cut })?.moreUnresolved, true)
})

test('only the nodes GitHub failed on are incomplete', () => {
  const page = parsePage(
    answer([prNode('a/b#1'), prNode('a/b#2'), prNode('a/b#3')], {
      errors: [
        { message: 'failed', path: ['search', 'nodes', 1, 'reviewDecision'] },
        // A hidden team's name: the request itself is still known
        {
          message: 'hidden',
          path: ['search', 'nodes', 2, 'reviewRequests', 'nodes', 0, 'requestedReviewer', 'name'],
        },
        { message: 'no path' },
      ],
    }),
  )
  assert.deepEqual(
    page.prs.map((pr) => pr.incomplete),
    [false, true, false],
  )
})

test('titles become one line, cut when too long', () => {
  const of = (title: unknown) => pullRequestOf(prNode('a/b#1', { title }))?.title
  assert.equal(of('  a\n\tb\u0007c '), 'a b c')
  assert.equal(of('é'.repeat(120)), 'é'.repeat(120))
  assert.equal(of('😀'.repeat(121)), `${'😀'.repeat(119)}…`)
  assert.equal(of(null), '')
})

test('unusable nodes are skipped', () => {
  assert.equal(pullRequestOf({}), null)
  assert.equal(pullRequestOf(prNode('a/b#1', { number: '1' })), null)
  assert.equal(pullRequestOf(prNode('a/b#1', { updatedAt: 'someday' })), null)
  assert.equal(pullRequestOf(prNode('a/b#1', { repository: null })), null)
  assert.equal(pullRequestOf(prNode('a/b#1', { url: 'javascript:alert(1)' })), null)
})

test('a partial answer returns both the rows and the errors', () => {
  const page = parsePage(
    answer([prNode('a/b#1'), null, {}], {
      total: 9,
      next: 'C1',
      errors: [{ message: 'SAML required' }],
    }),
  )
  assert.equal(page.prs.length, 1)
  assert.equal(page.unreadable, 2)
  assert.equal(page.total, 9)
  assert.equal(page.next, 'C1')
  assert.deepEqual(page.errors, ['SAML required'])
})

test('an unusable answer throws the reason', () => {
  assert.throws(() => parsePage('<html>'), /not JSON/)
  assert.throws(() => parsePage('{"errors":[{"message":"failed"}]}'), /GitHub: failed/)
  assert.throws(() => parsePage('{"message":"Bad credentials"}'), /GitHub: Bad credentials/)
  assert.throws(() => parsePage('[]'), /unexpected form/)
  assert.throws(() => parsePage('{"data":{"viewer":{"login":"me"},"search":null}}'), /unexpected/)
})

test('parses targets, letting only safe characters into the query', () => {
  assert.deepEqual(parseTargets('') as unknown, { qualifiers: [], invalid: [] })
  assert.deepEqual(parseTargets(' acme, shakechi/*\nacme/web.js ') as unknown, {
    qualifiers: ['user:acme', 'user:shakechi', 'repo:acme/web.js'],
    invalid: [],
  })
  assert.deepEqual(parseTargets('a/b/c -x "a" author:evil a/ /b acme/w:b').invalid, [
    'a/b/c',
    '-x',
    '"a"',
    'author:evil',
    'a/',
    '/b',
    'acme/w:b',
  ])
})

test('search queries', () => {
  const { mine, requested, reviewed: done } = searchesFor(['user:acme', 'repo:a/b'])
  assert.match(mine, /^is:pr is:open .*author:@me user:acme repo:a\/b$/)
  assert.match(requested, / review-requested:@me -author:@me /)
  assert.match(done, / reviewed-by:@me -review-requested:@me -author:@me /)
})
