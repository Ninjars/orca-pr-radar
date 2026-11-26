import { assert, test } from 'orca/testing'
import { answer, prNode, requested, reviewed, withDetails } from '../fixtures/samples.ts'
import { collect, MAX_ROWS } from './collect.ts'
import type { GitHub } from './gh.ts'
import type { PrRow } from './protocol.ts'

const placeOf = (row: PrRow) => row.url.replace('https://github.com/', '').replace('/pull/', ' #')

type Kind = 'mine' | 'requested' | 'reviewed'

function kindOf(q: string | null | undefined): Kind {
  if (q?.includes(' author:@me')) return 'mine'
  return q?.includes('reviewed-by:@me') ? 'reviewed' : 'requested'
}

function fake(answers: Partial<Record<Kind, (after: string | null, q: string) => string>>) {
  const asked: { kind: Kind; after: string | null; q: string }[] = []
  const reply = withDetails((variables) => {
    const q = typeof variables.q === 'string' ? variables.q : ''
    const after = typeof variables.after === 'string' ? variables.after : null
    const call = { kind: kindOf(q), after, q }
    asked.push(call)
    return answers[call.kind]?.(call.after, call.q) ?? answer([])
  })
  const github: GitHub = { graphql: (_query, variables) => reply(variables), dispose() {} }
  return { github, asked }
}

const at = (day: number) => ({ updatedAt: `2026-11-${String(day).padStart(2, '0')}T00:00:00Z` })

test('your PRs and review requests become rows, newest first', async () => {
  const { github } = fake({
    mine: () =>
      answer([
        prNode('me/notes#11', at(1)),
        prNode('acme/api#482', { ...at(3), reviewRequests: requested('kato') }),
      ]),
    requested: () => answer([prNode('acme/web#91', { ...at(2), author: { login: 'kato' } })]),
    reviewed: () =>
      answer([
        prNode('acme/web#88', {
          ...at(4),
          author: { login: 'sato' },
          latestOpinionatedReviews: reviewed('me', 'CHANGES_REQUESTED'),
        }),
        prNode('acme/web#80', { latestOpinionatedReviews: reviewed('me', 'APPROVED') }),
      ]),
  })
  const found = await collect(github, [])
  assert.deepEqual(
    found.mine.map((row) => [placeOf(row), row.state, row.note]),
    [
      ['acme/api #482', 'waiting', 'kato'],
      ['me/notes #11', 'todo', 'CI passed'],
    ],
  )
  assert.deepEqual(
    found.reviews.map((row) => [placeOf(row), row.state, row.note]),
    [
      ['acme/web #88', 'waiting', 'by sato'],
      ['acme/web #91', 'review', 'by kato'],
    ],
  )
  assert.equal(found.warning, null)
  assert.equal(found.unsettled, false)
})

test('targets go into all three searches', async () => {
  const { github, asked } = fake({})
  await collect(github, ['user:acme'])
  assert.equal(asked.length, 3)
  assert.ok(asked.every((call) => call.q.endsWith(' user:acme')))
})

test('reads further pages; a PR returned twice is one row', async () => {
  const { github, asked } = fake({
    mine: (after) =>
      after === null
        ? answer([prNode('a/b#1'), prNode('a/b#2')], { total: 3, next: 'C1' })
        : answer([prNode('a/b#2'), prNode('a/b#3')], { total: 3 }),
  })
  const found = await collect(github, [])
  assert.deepEqual(found.mine.map((row) => placeOf(row)).sort(), ['a/b #1', 'a/b #2', 'a/b #3'])
  assert.deepEqual(
    asked.filter((call) => call.kind === 'mine').map((call) => call.after),
    [null, 'C1'],
  )
  assert.equal(found.omitted, 0)
})

test('stops at the page limit and counts the rest', async () => {
  let page = 0
  const { github } = fake({
    mine: () => {
      page += 1
      const nodes = Array.from({ length: 50 }, (_, i) => prNode(`a/b#${page * 100 + i}`))
      return answer(nodes, { total: 230, next: `C${page}` })
    },
  })
  const found = await collect(github, [])
  assert.equal(found.mine.length, MAX_ROWS)
  assert.equal(found.omitted, 30)
})

test('a PR in both review searches is one Review row', async () => {
  const node = prNode('acme/web#91', {
    author: { login: 'kato' },
    latestOpinionatedReviews: reviewed('me', 'CHANGES_REQUESTED'),
  })
  const { github } = fake({ requested: () => answer([node]), reviewed: () => answer([node]) })
  const found = await collect(github, [])
  assert.deepEqual(
    found.reviews.map((row) => row.state),
    ['review'],
  )
})

test('an uncomputed conflict state falls back to the last known one', async () => {
  const of = (mergeable: string) =>
    fake({ mine: () => answer([prNode('a/b#1', { mergeable })]) }).github

  const first = await collect(of('UNKNOWN'), [])
  assert.equal(first.mine[0]?.state, 'todo')
  assert.equal(first.unsettled, true)

  const second = await collect(of('CONFLICTING'), [], first.mergeable)
  assert.equal(second.mine[0]?.state, 'fix')
  assert.equal(second.unsettled, false)

  const third = await collect(of('UNKNOWN'), [], second.mergeable)
  assert.equal(third.mine[0]?.state, 'fix')
  assert.equal(third.unsettled, true)
})

test('unreadable PRs are counted, with the reason', async () => {
  const { github } = fake({
    mine: () => answer([prNode('a/b#1'), null], { errors: [{ message: 'SAML required' }] }),
  })
  const found = await collect(github, [])
  assert.equal(found.mine.length, 1)
  assert.equal(found.warning, '1 pull request could not be read. SAML required')
})

test('one failed search fails the whole fetch, rather than show a partial list', async () => {
  const { github } = fake({ reviewed: () => '{"message":"Bad credentials"}' })
  await assert.rejects(collect(github, []), /Bad credentials/)
})

test('after one search fails, the others stop paging and are awaited before failing', async () => {
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const asked: string[] = []
  const github: GitHub = {
    async graphql(_query, { q, after }) {
      const kind = kindOf(typeof q === 'string' ? q : null)
      asked.push(`${kind}:${after ?? ''}`)
      if (kind === 'reviewed') throw new Error('failed')
      await held
      return answer([prNode('a/b#1')], { total: 99, next: 'C1' })
    },
    dispose() {},
  }
  let settled = false
  const collecting = collect(github, []).finally(() => {
    settled = true
  })
  const rejected = assert.rejects(collecting, /failed/)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(settled, false)
  release()
  await rejected
  assert.deepEqual(asked.sort(), ['mine:', 'requested:', 'reviewed:'])
})

test('rows show the number, and the repository without your own login', async () => {
  const { github } = fake({
    mine: () => answer([prNode('me/notes#1', at(9)), prNode('acme/api#2', at(8))]),
  })
  const found = await collect(github, [])
  assert.deepEqual(
    found.mine.map((row) => [row.number, row.repo]),
    [
      [1, 'notes'],
      [2, 'acme/api'],
    ],
  )
})

test('Thread details are fetched only for new or changed PRs, and expire', async () => {
  let node = prNode('a/b#1', {
    ...at(1),
    reviewThreads: {
      totalCount: 1,
      nodes: [
        {
          isResolved: false,
          first: { nodes: [{ author: { login: 'kato' } }] },
          last: {
            nodes: [
              { createdAt: '2026-11-02T00:00:00Z', author: { __typename: 'User', login: 'kato' } },
            ],
          },
        },
      ],
    },
  })
  const lookups: string[][] = []
  const reply = withDetails((variables) =>
    answer(String(variables.q).includes(' author:@me') ? [node] : []),
  )
  const github: GitHub = {
    graphql: (_query, variables) => {
      if (Array.isArray(variables.ids)) lookups.push(variables.ids)
      return reply(variables)
    },
    dispose() {},
  }

  const first = await collect(github, [])
  assert.deepEqual(lookups, [['PR_a/b#1']])
  // The details reach the verdict: kato spoke last on an open thread
  assert.equal(first.mine[0]?.state, 'reply')

  const same = await collect(github, [], first.mergeable, first.details)
  assert.equal(lookups.length, 1)
  assert.equal(same.mine[0]?.state, 'reply')

  node = { ...node, ...at(3) }
  await collect(github, [], first.mergeable, first.details)
  assert.equal(lookups.length, 2)

  const old = new Map([...first.details].map(([id, entry]) => [id, { ...entry, fetchedAt: 0 }]))
  node = { ...node, ...at(1) }
  await collect(github, [], first.mergeable, old)
  assert.equal(lookups.length, 3)
})

test('Details are looked up in batches', async () => {
  const nodes = Array.from({ length: 25 }, (_, i) => prNode(`a/b#${i}`))
  const lookups: number[] = []
  const reply = withDetails((variables) =>
    answer(String(variables.q).includes(' author:@me') ? nodes : []),
  )
  await collect(
    {
      graphql: (_query, variables) => {
        if (Array.isArray(variables.ids)) lookups.push(variables.ids.length)
        return reply(variables)
      },
      dispose() {},
    },
    [],
  )
  assert.deepEqual(lookups, [10, 10, 5])
})
