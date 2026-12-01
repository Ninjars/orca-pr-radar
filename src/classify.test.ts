import { assert, test } from 'orca/testing'
import {
  type Comment,
  mineVerdict,
  othersActivityAt,
  type PullRequest,
  type Review,
  type Reviewer,
  requestedVerdict,
  reviewedVerdict,
  type Thread,
} from './classify.ts'

function pr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: 'PR_1',
    number: 1,
    url: 'https://github.com/acme/api/pull/1',
    title: 'Title',
    owner: 'acme',
    repo: 'api',
    draft: false,
    updatedAt: 0,
    author: 'me',
    mergeable: 'yes',
    checks: 'passed',
    decision: null,
    requested: [],
    opinions: [],
    latest: [],
    unresolved: 0,
    moreUnresolved: false,
    viewerReview: null,
    viewerReviewedAt: null,
    lastCommitAt: null,
    branch: null,
    comments: [],
    threads: [],
    incomplete: false,
    ...overrides,
  }
}
const user = (name: string): Reviewer => ({ name, kind: 'user' })
const team = (name: string): Reviewer => ({ name, kind: 'team' })
const review = (login: string, state: Review['state'], bot = false): Review => ({
  login,
  state,
  bot,
  at: 0,
})

const CASES: [string, Partial<PullRequest>, string, string][] = [
  // Todo
  ['nothing requested or reviewed', {}, 'todo', 'CI passed'],
  ['no checks', { checks: 'none' }, 'todo', 'No checks'],
  ['checks running', { checks: 'running' }, 'todo', 'CI running'],
  ['Draft', { draft: true }, 'todo', 'Draft'],
  [
    'a draft stays Todo with failing CI',
    { draft: true, checks: 'failed' },
    'todo',
    'Draft · CI failed',
  ],
  [
    'a draft stays Todo with a conflict',
    { draft: true, mergeable: 'conflict' },
    'todo',
    'Draft · Conflict',
  ],
  [
    'a draft stays Todo with a review requested',
    { draft: true, requested: [user('kato')] },
    'todo',
    'Draft',
  ],
  [
    'short of required approvals with nobody else asked',
    { decision: 'required', opinions: [review('kato', 'approved')] },
    'todo',
    'kato approved · More reviews needed',
  ],
  ['only a dismissed review', { opinions: [review('kato', 'dismissed')] }, 'todo', 'CI passed'],
  [
    'a bot comment is not a review',
    { latest: [review('copilot', 'commented', true)] },
    'todo',
    'CI passed',
  ],
  ['your own comment does not count', { latest: [review('me', 'commented')] }, 'todo', 'CI passed'],
  // Waiting
  ['one reviewer requested', { requested: [user('kato')] }, 'waiting', 'kato'],
  ['two reviewers requested', { requested: [user('kato'), team('core')] }, 'waiting', 'kato, core'],
  [
    'three or more are counted',
    { requested: [user('a'), user('b'), user('c')] },
    'waiting',
    '3 reviewers',
  ],
  [
    'a hidden team goes after named reviewers',
    { requested: [{ name: null, kind: 'team' }, user('kato')] },
    'waiting',
    'kato, a team',
  ],
  [
    'two hidden teams',
    {
      requested: [
        { name: null, kind: 'team' },
        { name: null, kind: 'team' },
      ],
    },
    'waiting',
    '2 teams',
  ],
  [
    'requested, with CI running',
    { requested: [user('kato')], checks: 'running' },
    'waiting',
    'kato · CI running',
  ],
  [
    'one already approved',
    { requested: [user('sato')], opinions: [review('kato', 'approved')] },
    'waiting',
    'kato approved · sato',
  ],
  ['comment-only review', { latest: [review('kato', 'commented')] }, 'waiting', 'kato commented'],
  [
    're-requested after changes requested (the summary stays)',
    { decision: 'changes', opinions: [review('kato', 'changes')], requested: [user('kato')] },
    'waiting',
    'kato',
  ],
  [
    're-requested from someone who approved',
    { opinions: [review('kato', 'approved')], requested: [user('kato')] },
    'waiting',
    'kato',
  ],
  // Fix
  [
    'changes requested',
    { decision: 'changes', opinions: [review('kato', 'changes')], unresolved: 3 },
    'fix',
    'Changes requested · 3 unresolved',
  ],
  [
    'changes requested is Fix without required reviews too',
    { opinions: [review('kato', 'changes')] },
    'fix',
    'Changes requested',
  ],
  [
    'outstanding changes are Fix while someone else is requested',
    { opinions: [review('kato', 'changes')], requested: [user('sato')] },
    'fix',
    'Changes requested',
  ],
  [
    'a team name is not confused with a login',
    { opinions: [review('core', 'changes')], requested: [team('core')] },
    'fix',
    'Changes requested',
  ],
  ['only the summary says changes', { decision: 'changes' }, 'fix', 'Changes requested'],
  [
    'changes requested is Fix even on a draft',
    { draft: true, decision: 'changes' },
    'fix',
    'Changes requested',
  ],
  ['CI failed', { checks: 'failed' }, 'fix', 'CI failed'],
  ['conflict', { mergeable: 'conflict' }, 'fix', 'Conflict'],
  [
    'several reasons',
    { decision: 'changes', checks: 'failed', mergeable: 'conflict', unresolved: 3 },
    'fix',
    'Changes requested · CI failed · Conflict',
  ],
  [
    'approved but failing CI is Fix',
    { decision: 'approved', checks: 'failed' },
    'fix',
    'CI failed',
  ],
  // Merge
  [
    'approved',
    { decision: 'approved', opinions: [review('kato', 'approved')] },
    'merge',
    'CI passed',
  ],
  [
    'approved in a repository without required reviews',
    { opinions: [review('kato', 'approved')], checks: 'none' },
    'merge',
    'No checks',
  ],
  [
    'enough approvals is Merge even with a pending request',
    { decision: 'approved', requested: [user('sato')] },
    'merge',
    'CI passed',
  ],
  [
    'never Merge with unread data',
    { opinions: [review('kato', 'approved')], incomplete: true },
    'todo',
    'kato approved · Not fully read',
  ],
  [
    'never Merge with unread data, even if the summary approves',
    { decision: 'approved', checks: 'none', incomplete: true },
    'todo',
    'Not fully read',
  ],
  [
    'known blockers are Fix despite unread data',
    { checks: 'failed', incomplete: true },
    'fix',
    'CI failed · Not fully read',
  ],
  [
    'a partial thread count shows as a lower bound',
    { decision: 'changes', unresolved: 100, moreUnresolved: true },
    'fix',
    'Changes requested · 100+ unresolved',
  ],
  [
    'an unknown conflict state does not block',
    { decision: 'approved', mergeable: 'unknown' },
    'merge',
    'CI passed',
  ],
]

for (const [name, overrides, state, note] of CASES) {
  test(`mine: ${name}`, () => {
    assert.deepEqual(mineVerdict(pr(overrides)) as unknown, { state, note })
  })
}

test('requested reviews note blockers without changing state', () => {
  const other = { author: 'kato' }
  assert.deepEqual(requestedVerdict(pr(other), 'me') as unknown, {
    state: 'review',
    note: 'by kato',
  })
  assert.equal(
    requestedVerdict(pr({ ...other, draft: true, checks: 'failed', mergeable: 'conflict' }), 'me')
      .note,
    'by kato · Draft · CI failed · Conflict',
  )
  assert.equal(requestedVerdict(pr({ author: null }), 'me').note, 'by ghost')
})

test("reviewed PRs are listed only while it is the author's turn", () => {
  const verdict = (overrides: Partial<PullRequest>) =>
    reviewedVerdict(pr({ author: 'kato', ...overrides }), 'me')
  const waiting: unknown = { state: 'waiting', note: 'by kato' }

  assert.deepEqual(verdict({ opinions: [review('me', 'changes')] }) as unknown, waiting)
  assert.deepEqual(verdict({ viewerReview: 'commented' }) as unknown, waiting)
  assert.equal(verdict({ opinions: [review('me', 'approved')] }), null)
  // A comment after approving does not reopen it
  assert.equal(verdict({ opinions: [review('me', 'approved')], viewerReview: 'commented' }), null)
  assert.deepEqual(
    verdict({ opinions: [review('me', 'changes')], viewerReview: 'commented' }) as unknown,
    waiting,
  )
  assert.equal(verdict({ opinions: [review('me', 'dismissed')] }), null)
  assert.equal(verdict({ opinions: [review('sato', 'changes')] }), null)
})

const said = (login: string, at: number, bot = false): Comment => ({ login, at, bot })
const thread = (starter: string, last: Comment, resolved = false): Thread => ({
  resolved,
  starter,
  last,
})

test('Mine: comments waiting for a reply make it Reply, or Fix when CI fails too', () => {
  const cases: [Partial<PullRequest>, string, string][] = [
    // Someone else spoke last on an open thread
    [{ threads: [thread('kato', said('kato', 5))] }, 'reply', '1 unanswered'],
    // Answered, resolved, or only a bot: nothing to do
    [{ threads: [thread('kato', said('me', 6))] }, 'todo', 'CI passed'],
    [{ threads: [thread('kato', said('kato', 5), true)] }, 'todo', 'CI passed'],
    [{ threads: [thread('bot', said('copilot', 5, true))] }, 'todo', 'CI passed'],
    // Conversation comments after my last comment or push
    [{ comments: [said('me', 1), said('kato', 2)], lastCommitAt: 1 }, 'reply', '1 unanswered'],
    [{ comments: [said('kato', 2), said('me', 3)] }, 'todo', 'CI passed'],
    [{ comments: [said('kato', 2)], lastCommitAt: 3 }, 'todo', 'CI passed'],
    [
      { draft: true, checks: 'failed', comments: [said('kato', 2)] },
      'reply',
      '1 unanswered · Draft · CI failed',
    ],
    [{ checks: 'failed', comments: [said('kato', 2)] }, 'fix', '1 unanswered · CI failed'],
    [
      { decision: 'changes', unresolved: 2, threads: [thread('kato', said('kato', 5))] },
      'fix',
      'Changes requested · 1 unanswered',
    ],
  ]
  for (const [overrides, state, note] of cases) {
    assert.deepEqual(
      mineVerdict(pr(overrides)) as unknown,
      { state, note },
      JSON.stringify(overrides),
    )
  }
})

test('Reviews: a re-request says so, and whether there are new commits', () => {
  const other = { author: 'kato' }
  assert.equal(
    requestedVerdict(pr({ ...other, viewerReview: 'changes', viewerReviewedAt: 1 }), 'me').note,
    'Re-requested · by kato',
  )
  assert.equal(
    requestedVerdict(
      pr({ ...other, viewerReview: 'commented', viewerReviewedAt: 1, lastCommitAt: 2 }),
      'me',
    ).note,
    'Re-requested · New commits · by kato',
  )
})

test('Reviews: replies to my threads make it my turn, even after approving', () => {
  const replied = { author: 'kato', threads: [thread('me', said('kato', 5))] }
  assert.deepEqual(
    reviewedVerdict(pr({ ...replied, opinions: [review('me', 'approved')] }), 'me') as unknown,
    { state: 'review', note: '1 reply · by kato' },
  )
  // A thread someone else started does not count as a reply to me
  assert.equal(
    reviewedVerdict(pr({ author: 'kato', threads: [thread('sato', said('kato', 5))] }), 'me'),
    null,
  )
})

test("Latest activity ignores me and bots; commits count only on others' PRs", () => {
  const busy = pr({
    author: 'kato',
    lastCommitAt: 9,
    comments: [said('me', 20), said('sato', 4), said('ci', 30, true)],
    threads: [thread('me', said('kato', 7))],
  })
  assert.equal(othersActivityAt(busy, 'me'), 9)
  assert.equal(othersActivityAt({ ...busy, author: 'me' }, 'me'), 7)
  assert.equal(othersActivityAt(pr(), 'me'), null)
})
