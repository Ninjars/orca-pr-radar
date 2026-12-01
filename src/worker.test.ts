import { assert, type MockHost, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { answer, prNode, withDetails } from '../fixtures/samples.ts'
import type { PrRow, PrsState } from './protocol.ts'
import { createWorker, type Worker } from './worker.ts'
import type { WorkspacePlan } from './workspace.ts'

const placeOf = (row: PrRow) => row.url.replace('https://github.com/', '').replace('/pull/', ' #')

interface Fake {
  commands: string[]
  queries: string[]
  disposes: number
  reply: (q: string) => string | Promise<string>
}

async function start(
  options: {
    settings?: Record<string, string>
    reply?: Fake['reply']
    host?: MockHost
    focusTab?: (url: string) => Promise<boolean>
    createWorkspace?: (plan: WorkspacePlan) => Promise<void>
    // By clone path, the GitHub repositories its remotes point at
    remotes?: Record<string, string[]>
  } = {},
) {
  const fake: Fake = {
    commands: [],
    queries: [],
    disposes: 0,
    reply: options.reply ?? (() => answer([])),
  }
  const details = withDetails((variables) => {
    const q = typeof variables.q === 'string' ? variables.q : ''
    fake.queries.push(q)
    return fake.reply(q)
  })
  let worker: Worker | null = null
  let api: OrcaWorkerApi | null = null
  const mounted = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        api = orca
        worker = createWorker(
          orca,
          (command) => {
            fake.commands.push(command)
            return {
              graphql: (_query, variables) => details(variables),
              dispose() {
                fake.disposes += 1
              },
            }
          },
          {
            settleMs: 5,
            focusTab: options.focusTab ?? (async () => false),
            createWorkspace: options.createWorkspace ?? (async () => undefined),
            readRemotes: async (path) =>
              (options.remotes?.[path] ?? [])
                .map((repo, i) => `r${i}\tgit@github.com:${repo}.git (fetch)`)
                .join('\n'),
          },
        )
      },
      deactivate: () => worker?.dispose(),
    },
    { host: options.host ?? mockHost({ settings: options.settings ?? {} }) },
  )
  return {
    fake,
    mounted,
    refresh: (maxAgeMs = 0) => mounted.request('prs.refresh', { maxAgeMs }),
    change: async (key: string, value: string) =>
      (api as OrcaWorkerApi | null)?.settings.set(key, value),
    states: () => mounted.posts.map((post) => post.payload as PrsState),
  }
}

/** Polls briefly, then fails rather than hang. */
async function until(happened: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !happened(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  assert.ok(happened(), 'it never happened')
}

const isMine = (q: string) => q.includes(' author:@me')
const oneOfMine =
  (overrides = {}) =>
  (q: string) =>
    answer(isMine(q) ? [prNode('a/b#1', overrides)] : [])

test('without polling, nothing is fetched until the panel asks', async () => {
  const { fake, mounted } = await start()
  const state = await mounted.request('prs.get')
  assert.equal(state.status, 'starting')
  assert.equal(fake.queries.length, 0)
  await mounted.deactivate()
})

test('fetches, posting progress and the result', async () => {
  const { mounted, refresh, states } = await start({ reply: oneOfMine() })
  const state = await refresh()
  assert.equal(state.status, 'ready')
  assert.equal(state.mine.map(placeOf)[0], 'a/b #1')
  assert.equal(state.fetching, false)
  assert.ok(state.fetchedAt !== null)
  assert.deepEqual(
    states().map((posted) => [posted.status, posted.fetching]),
    [
      ['starting', true],
      ['ready', true],
      ['ready', false],
    ],
  )
  await mounted.deactivate()
})

test('a fresh result is reused; overlapping requests share one fetch', async () => {
  const { fake, mounted, refresh } = await start()
  await Promise.all([refresh(), refresh(), refresh(60_000)])
  assert.equal(fake.queries.length, 3)
  await refresh(60_000)
  assert.equal(fake.queries.length, 3)
  await refresh(0)
  assert.equal(fake.queries.length, 6)
  await mounted.deactivate()
})

test('a failure keeps earlier rows; the next success clears it', async () => {
  const { fake, mounted, refresh } = await start({ reply: oneOfMine() })
  await refresh()
  fake.reply = () => {
    throw new Error('GitHub did not answer in time')
  }
  const failed = await refresh()
  assert.equal(failed.status, 'problem')
  assert.equal(failed.problem, 'GitHub did not answer in time')
  assert.equal(failed.mine.length, 1)
  assert.equal(failed.fetching, false)

  // After a failure, fetch even when fresh
  fake.reply = oneOfMine()
  const fixed = await refresh(60_000)
  assert.equal(fixed.status, 'ready')
  assert.equal(fixed.problem, null)
  await mounted.deactivate()
})

test('uncomputed conflicts trigger exactly one re-fetch', async () => {
  const { fake, mounted, refresh } = await start({ reply: oneOfMine({ mergeable: 'UNKNOWN' }) })
  await refresh()
  assert.equal(fake.queries.length, 6)
  await mounted.deactivate()
})

test('uses the targets and command settings, reporting unreadable targets', async () => {
  const { fake, mounted, refresh } = await start({
    settings: { targets: 'acme/* a/b/c', command: '/opt/gh' },
  })
  const state = await refresh()
  assert.deepEqual(fake.commands, ['/opt/gh'])
  assert.ok(fake.queries.every((q) => q.endsWith(' user:acme')))
  assert.equal(state.warning, 'Ignored targets: a/b/c')
  await mounted.deactivate()
})

test('no readable target stops rather than showing everything', async () => {
  const { fake, mounted, refresh } = await start({ settings: { targets: '"x"' } })
  const state = await refresh()
  assert.equal(state.status, 'problem')
  assert.match(state.problem ?? '', /targets setting: "x"/)
  assert.equal(fake.queries.length, 0)
  await mounted.deactivate()
})

test('disposed mid-fetch, it posts nothing', async () => {
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const { fake, mounted, refresh, states } = await start({
    reply: async () => {
      await held
      return answer([])
    },
  })
  const asking = refresh().catch(() => null)
  await until(() => fake.queries.length === 3)
  const before = states().length
  await mounted.deactivate()
  release()
  await asking
  assert.equal(fake.disposes, 1)
  assert.equal(states().length, before)
})

test('a settings change drops the old fetch and fetches again', async () => {
  const held: (() => void)[] = []
  const { fake, mounted, refresh, change, states } = await start({
    reply: async (q) => {
      if (!q.includes('user:acme')) await new Promise<void>((resolve) => held.push(resolve))
      return answer(isMine(q) ? [prNode(q.includes('user:acme') ? 'acme/api#1' : 'old/old#1')] : [])
    },
  })
  const first = refresh()
  await until(() => held.length === 3)
  await change('targets', 'acme')
  await until(() => states().at(-1)?.status === 'ready' && states().at(-1)?.fetching === false)
  // The fetch under the old settings lands late
  for (const release of held) release()
  await first
  const last = states().at(-1)
  assert.deepEqual(
    last?.mine.map((row) => placeOf(row)),
    ['acme/api #1'],
  )
  assert.ok(states().every((posted) => posted.mine.every((row) => placeOf(row) !== 'old/old #1')))
  assert.equal(fake.disposes, 1)
  await mounted.deactivate()
})

test('a result too big to post still returns as the answer', async () => {
  let page = 0
  const nodes = () => {
    page += 1
    return Array.from({ length: 50 }, (_, i) =>
      prNode(`${'o'.repeat(39)}/${'r'.repeat(100)}#${page * 100 + i}`, { title: '€'.repeat(120) }),
    )
  }
  const { mounted, refresh, states } = await start({
    reply: () => answer(nodes(), { total: 999, next: `C${page}` }),
  })
  const state = await refresh()
  assert.equal(state.status, 'ready')
  assert.equal(state.mine.length, 200)
  assert.ok(states().every((posted) => posted.status === 'starting'))
  await mounted.deactivate()
})

test('Status bar counts what needs you; a new reason notifies, startup does not', async () => {
  const failing = (q: string) =>
    answer(
      isMine(q)
        ? [
            prNode('a/b#1', {
              commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
            }),
          ]
        : [],
    )
  const { fake, mounted, refresh } = await start({ reply: failing })
  await refresh()
  const host = mounted.host
  assert.deepEqual(
    host.callsOf('statusBar.update').map((p) => (p as { text: string }).text),
    ['1 PR needs you'],
  )
  assert.equal(host.callsOf('notifications.show').length, 0)

  // The same reason again: no notification
  await refresh()
  assert.equal(host.callsOf('notifications.show').length, 0)

  // A review request arrives
  fake.reply = (q) =>
    q.includes('review-requested:@me') && !q.includes('reviewed-by')
      ? answer([prNode('a/c#2', { author: { login: 'kato' } })])
      : failing(q)
  await refresh()
  assert.equal((host.callsOf('statusBar.update').at(-1) as { text: string }).text, '2 PRs need you')
  const shown = host.callsOf('notifications.show') as { title: string; body: string }[]
  assert.equal(shown.length, 1)
  assert.equal(shown[0]?.title, 'Review requested · by kato')
  assert.match(shown[0]?.body ?? '', /^a\/c · /)
  await mounted.deactivate()
})

test('Notifications can be turned off', async () => {
  const { fake, mounted, refresh } = await start({
    settings: { notify: false as unknown as string },
  })
  await refresh()
  fake.reply = (q) =>
    q.includes('review-requested:@me') && !q.includes('reviewed-by')
      ? answer([prNode('a/c#2', { author: { login: 'kato' } })])
      : answer([])
  await refresh()
  assert.equal(mounted.host.callsOf('notifications.show').length, 0)
  await mounted.deactivate()
})

test('A long status bar tooltip is clipped, not refused', async () => {
  const many = (q: string) =>
    answer(
      isMine(q)
        ? Array.from({ length: 20 }, (_, i) =>
            prNode(`acme/some-long-repository-name#${i}`, { mergeable: 'CONFLICTING' }),
          )
        : [],
    )
  const { mounted, refresh } = await start({ reply: many })
  await refresh()
  const [update] = mounted.host.callsOf('statusBar.update') as { tooltip: string }[]
  assert.ok((update?.tooltip.length ?? 0) <= 256)
  assert.deepEqual(mounted.refusals, [])
  await mounted.deactivate()
})

const reviewsOf = (...list: [string, string, string][]) => ({
  totalCount: list.length,
  nodes: list.map(([login, state, at]) => ({
    state,
    submittedAt: at,
    author: { __typename: 'User', login },
  })),
})
const failingChecks = { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] }
const requestedOnly = (q: string) =>
  q.includes('review-requested:@me') && !q.includes('reviewed-by')

test('A re-request after another review notifies; a CI change on the same request does not', async () => {
  let node = prNode('a/c#2', { author: { login: 'kato' } })
  const { mounted, refresh } = await start({
    reply: (q) => answer(requestedOnly(q) ? [node] : []),
  })
  await refresh()
  const shown = () => mounted.host.callsOf('notifications.show') as { title: string }[]

  node = { ...node, commits: failingChecks }
  await refresh()
  assert.equal(shown().length, 0)

  node = {
    ...node,
    viewerLatestReview: { state: 'COMMENTED', submittedAt: '2026-11-20T00:00:00Z' },
  }
  await refresh()
  assert.equal(shown().length, 1)
  assert.match(shown()[0]?.title ?? '', /^Re-requested/)
  await mounted.deactivate()
})

test('A review submitted on your pull request notifies, once', async () => {
  let node = prNode('a/b#1')
  const { mounted, refresh } = await start({ reply: (q) => answer(isMine(q) ? [node] : []) })
  await refresh()
  const shown = () => mounted.host.callsOf('notifications.show') as { title: string }[]

  node = { ...node, latestReviews: reviewsOf(['kato', 'APPROVED', '2026-11-25T00:00:00Z']) }
  await refresh()
  await refresh()
  assert.deepEqual(
    shown().map((n) => n.title),
    ['kato approved'],
  )

  // Changes requested makes it need you: one line, with the reason
  node = {
    ...node,
    reviewDecision: 'CHANGES_REQUESTED',
    latestOpinionatedReviews: reviewsOf(['sato', 'CHANGES_REQUESTED', '2026-11-26T00:00:00Z']),
    latestReviews: reviewsOf(
      ['kato', 'APPROVED', '2026-11-25T00:00:00Z'],
      ['sato', 'CHANGES_REQUESTED', '2026-11-26T00:00:00Z'],
    ),
  }
  await refresh()
  assert.deepEqual(
    shown().map((n) => n.title),
    ['kato approved', 'Changes requested'],
  )
  await mounted.deactivate()
})

test('Reviews that were already there at startup do not notify', async () => {
  const node = prNode('a/b#1', {
    latestReviews: reviewsOf(['kato', 'APPROVED', '2026-11-25T00:00:00Z']),
  })
  const { mounted, refresh } = await start({ reply: (q) => answer(isMine(q) ? [node] : []) })
  await refresh()
  await refresh()
  assert.equal(mounted.host.callsOf('notifications.show').length, 0)
  await mounted.deactivate()
})

test('A failing notification does not turn a successful fetch into a problem', async () => {
  const host = mockHost({ settings: {} })
  const { fake, mounted, refresh } = await start({ host })
  await refresh()
  fake.reply = (q) =>
    requestedOnly(q) ? answer([prNode('a/c#2', { author: { login: 'kato' } })]) : answer([])
  // A fetch reads settings for targets, then command, then notify: fail only the third
  let reads = 0
  host.respond('settings.get', () => {
    reads += 1
    if (reads === 3) throw new Error('settings unavailable')
    return { settings: {} }
  })
  const state = await refresh()
  assert.equal(state.status, 'ready')
  assert.equal(state.reviews.length, 1)
  await mounted.deactivate()
})

test('prs.focus says whether a tab was brought forward, and false when a browser cannot be asked', async () => {
  const asked: string[] = []
  const found = await start({
    focusTab: async (url) => {
      asked.push(url)
      return true
    },
  })
  const url = 'https://github.com/acme/api/pull/482'
  assert.equal(await found.mounted.request('prs.focus', { url }), true)
  assert.deepEqual(asked, [url])
  await found.mounted.deactivate()

  const denied = await start({
    focusTab: async () => {
      throw new Error('Not authorized to send Apple events to Google Chrome. (-1743)')
    },
  })
  assert.equal(await denied.mounted.request('prs.focus', { url }), false)
  await denied.mounted.deactivate()
})

test('Rows get the workspace with their branch checked out, and can open it', async () => {
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'main',
            kind: 'worktree',
            name: 'main',
            path: '/m',
            branch: 'refs/heads/main',
            hostId: 'local',
          },
          {
            id: 'other',
            kind: 'worktree',
            name: 'x',
            projectId: 'web-repo',
            path: '/o',
            branch: 'refs/heads/api-1',
            hostId: 'local',
          },
          {
            id: 'ws',
            kind: 'worktree',
            name: 'x',
            projectId: 'api-repo',
            path: '/w',
            branch: 'refs/heads/api-1',
            hostId: 'local',
          },
        ],
        truncated: false,
      },
      'workspace.open': { opened: true },
      'project.list': {
        projects: [{ id: 'api-repo', name: 'x', kind: 'git', hostId: 'local', path: '/api' }],
        truncated: false,
      },
    },
  })
  const { mounted, refresh } = await start({
    host,
    remotes: { '/api': ['acme/api'] },
    reply: (q) => answer(isMine(q) ? [prNode('acme/api#1'), prNode('acme/api#2')] : []),
  })
  const state = await refresh()
  const ids = Object.fromEntries(state.mine.map((row) => [row.number, row.workspaceId]))
  // The same branch in another project loses to the one of the repository
  assert.deepEqual(ids, { 1: 'ws', 2: null })
  await mounted.request('prs.openWorkspace', { workspaceId: 'ws' })
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'ws' }])
  await mounted.deactivate()
})

test('A workspace list Orca refuses leaves rows without a workspace, not a problem', async () => {
  const { mounted, refresh } = await start({
    host: mockHost({ capabilities: ['settings:own', 'notifications:show'] }),
    reply: (q) => answer(isMine(q) ? [prNode('acme/api#1')] : []),
  })
  const state = await refresh()
  assert.equal(state.status, 'ready')
  assert.equal(state.mine[0]?.workspaceId, null)
  await mounted.deactivate()
})

test('A workspace removed or created links the rows again without fetching', async () => {
  const api1 = {
    id: 'ws',
    kind: 'worktree',
    name: 'x',
    path: '/w',
    branch: 'api-1',
    hostId: 'local',
  }
  const host = mockHost({ results: { 'workspace.list': { workspaces: [api1], truncated: false } } })
  const { fake, mounted, refresh, states } = await start({
    host,
    reply: (q) => answer(isMine(q) ? [prNode('acme/api#1')] : []),
  })
  await refresh()
  const fetches = fake.queries.length
  const linkedTo = () => states().at(-1)?.mine[0]?.workspaceId

  host.respond('workspace.list', { workspaces: [], truncated: false })
  await mounted.emit('workspace.removed', { workspaceId: 'ws', kind: 'worktree', path: '/w' })
  await until(() => linkedTo() === null)

  host.respond('workspace.list', { workspaces: [api1], truncated: false })
  await mounted.emit('workspace.created', {
    workspaceId: 'ws',
    kind: 'worktree',
    path: '/w',
    branch: 'api-1',
  })
  await until(() => linkedTo() === 'ws')
  assert.equal(fake.queries.length, fetches)
  await mounted.deactivate()
})

test('A row whose repository has a local project can have a workspace made for it', async () => {
  const project = (id: string, extra = {}) => ({
    id,
    name: 'x',
    kind: 'git',
    hostId: 'local',
    path: `/code/${id}`,
    ...extra,
  })
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'project.list': {
        projects: [
          project('api'),
          project('web', { hostId: 'ssh:box' }),
          project('docs', { kind: 'folder' }),
          project('other'),
        ],
        truncated: false,
      },
    },
  })
  const plans: WorkspacePlan[] = []
  const { mounted, refresh } = await start({
    host,
    // A fork's clone: one remote is the fork, the other the repository the PRs are in
    remotes: {
      '/code/api': ['me/api', 'Acme/API'],
      '/code/web': ['acme/web'],
      '/code/docs': ['acme/docs'],
      '/code/other': ['acme/other'],
    },
    createWorkspace: async (plan) => {
      plans.push(plan)
    },
    reply: (q) =>
      answer(
        isMine(q)
          ? [
              prNode('acme/api#1', { title: 'Retry less' }),
              prNode('acme/web#2'),
              prNode('acme/docs#3'),
              prNode('acme/gone#4'),
            ]
          : [],
      ),
  })
  const state = await refresh()
  const projects = Object.fromEntries(state.mine.map((row) => [row.number, row.projectId]))
  // Only a local Git project whose remotes point at the repository counts
  assert.deepEqual(projects, { 1: 'api', 2: null, 3: null, 4: null })

  const api = state.mine.find((row) => row.number === 1)
  await mounted.request('prs.createWorkspace', { id: api?.id ?? '' })
  assert.deepEqual(plans, [
    {
      path: '/code/api',
      projectId: 'api',
      remote: 'r1',
      branch: 'api-1',
      number: 1,
      title: 'Retry less',
    },
  ])
  const web = state.mine.find((row) => row.number === 2)
  await assert.rejects(
    mounted.request('prs.createWorkspace', { id: web?.id ?? '' }),
    /no local project/,
  )
  await mounted.deactivate()
})
