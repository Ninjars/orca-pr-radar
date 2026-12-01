import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { MineState, PrRow, PrsState, ReviewState } from './protocol.ts'

const DAY = 24 * 60 * 60 * 1000

function row<S extends string>(
  branch: string,
  state: S,
  days = 0,
  extra: Partial<PrRow<S>> = {},
): PrRow<S> {
  return {
    id: branch,
    url: `https://github.com/acme/${branch.replace('-', '/pull/')}`,
    number: Number(branch.split('-')[1]),
    repo: 'acme/any',
    title: `${branch} title`,
    note: 'CI passed',
    // Slightly older, so a row exactly on an age boundary does not flake
    updatedAt: Date.now() - days * DAY - 1000,
    draft: false,
    branch: null,
    workspaceId: null,
    projectId: null,
    state,
    attention: state === 'fix' || state === 'review',
    activityAt: null,
    headline: 'CI passed',
    alertKey: '',
    submitted: [],
    ...extra,
  }
}

const API = { repo: 'acme/api' }
const WEB = { repo: 'acme/web' }
const DOCS = { repo: 'acme/docs' }

const MINE: PrRow<MineState>[] = [
  row('api-501', 'todo', 0.5, { ...API, draft: true, note: 'Draft' }),
  row('api-498', 'todo', 1, API),
  row('web-97', 'todo', 3, { ...WEB, draft: true, note: 'Draft' }),
  row('notes-11', 'todo', 8, { repo: 'notes' }),
  row('api-455', 'todo', 40, { ...API, draft: true, note: 'Draft' }),
  row('api-490', 'waiting', 1, { ...API, note: 'kato' }),
  row('api-482', 'fix', 2, { ...API, note: 'Changes requested · 3 unresolved' }),
  row('dots-3', 'fix', 30, { repo: 'dotfiles', note: 'Conflict', draft: true }),
  row('docs-17', 'merge', 5, DOCS),
]
const REVIEWS: PrRow<ReviewState>[] = [
  row('web-91', 'review', 0, { ...WEB, note: 'Re-requested · by kato', activityAt: Date.now() }),
  row('docs-12', 'waiting', 45, { ...DOCS, note: 'by mori' }),
]

function ready(overrides: Partial<PrsState> = {}): PrsState {
  return {
    status: 'ready',
    problem: null,
    warning: null,
    mine: MINE,
    reviews: REVIEWS,
    omitted: 0,
    fetchedAt: Date.now(),
    fetching: false,
    ...overrides,
  }
}

const STARTING = ready({ status: 'starting', mine: [], reviews: [], fetchedAt: null })

async function open(
  state: PrsState = ready(),
  persisted: Record<string, unknown> = {},
  // Whether the worker finds the PR already open in a tab
  focused = false,
) {
  const asked: number[] = []
  const focusAsked: string[] = []
  const workspacesOpened: string[] = []
  const workspacesMade: string[] = []
  const host = mockHost({
    requests: {
      'prs.get': () => state,
      'prs.refresh': ({ maxAgeMs }: { maxAgeMs: number }) => {
        asked.push(maxAgeMs)
        return state
      },
      'prs.focus': ({ url }: { url: string }) => {
        focusAsked.push(url)
        return focused
      },
      'prs.createWorkspace': ({ id }: { id: string }) => {
        if (id === 'dots-3') throw hostError('action_failed', 'branch not found')
        workspacesMade.push(id)
        return { created: true as const }
      },
      'prs.openWorkspace': ({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === 'gone') throw hostError('action_failed', 'no such workspace')
        workspacesOpened.push(workspaceId)
        return { opened: true as const }
      },
    },
    results: { 'shell.openExternal': { opened: true } },
  })
  const view = await mount(panel, { host, persisted: { plugin: persisted } })
  const shows = (text: string) => view.find({ text }) !== null
  const close = async () => {
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    await view.unmount()
  }
  return { view, host, asked, focusAsked, workspacesOpened, workspacesMade, shows, close }
}

const lists = (view: Awaited<ReturnType<typeof open>>['view']) =>
  // A List per row, labelled with its section
  [...new Set(view.findAll({ type: 'List' }).map((list) => list.label))]
const order = (view: Awaited<ReturnType<typeof open>>['view']) =>
  view.findAll({ type: 'ListItem' }).map((item) => item.key)

test('A section per repository, the ones that need you first, then the most recent', async () => {
  const { view, close } = await open()
  assert.deepEqual(lists(view), ['acme/web', 'acme/api', 'dotfiles', 'acme/docs', 'notes'])
  await close()
})

test('Within a repository, what needs you first, then by state, then newest', async () => {
  const { view, close } = await open()
  assert.deepEqual(order(view).slice(0, 7), [
    'web-91',
    'web-97',
    'api-482',
    'api-501',
    'api-498',
    'api-455',
    'api-490',
  ])
  await close()
})

test('Your pull requests and reviews share a section, each labelled', async () => {
  const { shows, close } = await open()
  assert.ok(shows('Review'))
  assert.ok(shows('Re-requested · by kato') && shows('#91 web-91 title'))
  assert.ok(shows('Changes requested · 3 unresolved'))
  assert.ok(shows('Reviewed'))
  await close()
})

test('Says how many need you, overall and per repository', async () => {
  const { view, shows, close } = await open()
  assert.ok(shows('3 need you'))
  const api = view.find({ type: 'Collapsible', label: 'acme/api' })
  assert.match(JSON.stringify(api?.props ?? {}), /1 needs you · 5 open/)
  await close()
})

test('Nothing needs you, and no pull requests at all', async () => {
  const { view, shows, close } = await open(ready({ mine: [], reviews: [] }))
  assert.ok(shows('Nothing needs you'))
  assert.ok(view.find({ label: 'No open pull requests' }) ?? shows('No open pull requests'))
  await close()
})

test('A folded repository stays folded next time', async () => {
  const first = await open()
  await first.view.toggle({ type: 'Collapsible', label: 'acme/api' })
  assert.deepEqual(first.view.persisted.plugin.collapsedRepos, ['acme/api'])
  await first.close()
})

test('New activity is marked until you open it', async () => {
  const { view, shows, close } = await open(ready(), { since: 1 })
  assert.ok(shows('New'))
  assert.ok(shows('Mark 1 seen'))
  await view.press({ testId: 'web-91' })
  assert.ok(!shows('New'))
  assert.ok(!shows('Mark 1 seen'))
  await close()
})

test('Mark seen clears every marker', async () => {
  const { view, shows, close } = await open(ready(), { since: 1 })
  await view.press({ text: 'Mark 1 seen' })
  assert.ok(!shows('New'))
  await close()
})

test('Activity before the first run is not new', async () => {
  const { shows, close } = await open(ready(), { since: Date.now() + 60_000 })
  assert.ok(!shows('New'))
  await close()
})

test('pressing a row opens the PR in the browser', async () => {
  const { view, host, close } = await open()
  await view.press({ testId: 'api-482' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [
    { url: 'https://github.com/acme/api/pull/482' },
  ])
  await close()
})

test('a PR already open in a tab is brought forward instead of opened again', async () => {
  const { view, host, focusAsked, close } = await open(ready(), {}, true)
  await view.press({ testId: 'api-482' })
  assert.deepEqual(focusAsked, ['https://github.com/acme/api/pull/482'])
  assert.deepEqual(host.callsOf('shell.openExternal'), [])
  await close()
})

test('a failed open shows why, until the next open succeeds', async () => {
  const { view, host, shows, close } = await open()
  host.respond('shell.openExternal', () => {
    throw hostError('action_failed', 'no browser')
  })
  await view.press({ testId: 'api-482' })
  assert.ok(shows('The browser: no browser'))
  assert.ok(view.find({ label: 'Could not open' }))
  host.respond('shell.openExternal', { opened: true })
  await view.press({ testId: 'api-482' })
  assert.ok(!shows('The browser: no browser'))
  await close()
})

test('A row with a workspace has a button that opens it; a failure says why', async () => {
  const withWorkspace = (id: string) => (r: PrRow<MineState>) =>
    r.id === 'api-482' ? { ...r, workspaceId: id } : r
  const { view, host, workspacesOpened, close } = await open(
    ready({ mine: MINE.map(withWorkspace('ws-1')) }),
  )
  assert.equal(view.findAll({ label: 'Open its workspace' }).length, 1)
  await view.press({ label: 'Open its workspace' })
  assert.deepEqual(workspacesOpened, ['ws-1'])
  // Not the browser
  assert.deepEqual(host.callsOf('shell.openExternal'), [])
  await close()

  const gone = await open(ready({ mine: MINE.map(withWorkspace('gone')) }))
  await gone.view.press({ label: 'Open its workspace' })
  assert.ok(gone.shows('The workspace: no such workspace'))
  await gone.view.press({ label: 'Dismiss' })
  assert.ok(!gone.shows('The workspace: no such workspace'))
  await gone.close()
})

test('A row with a local project and no workspace can have one made', async () => {
  const local = (r: PrRow<MineState>) =>
    ['api-482', 'dots-3'].includes(r.id) ? { ...r, branch: r.id, projectId: 'github:acme/api' } : r
  const { view, workspacesMade, shows, close } = await open(ready({ mine: MINE.map(local) }))
  assert.equal(view.findAll({ label: 'Make a workspace for it' }).length, 2)
  const [api, dots] = view.findAll({ label: 'Make a workspace for it' })
  // acme/api comes before dotfiles
  await view.press(api as NonNullable<typeof api>)
  assert.deepEqual(workspacesMade, ['api-482'])
  await view.press(dots as NonNullable<typeof dots>)
  assert.ok(shows('The new workspace: branch not found'))
  await close()
})

test('Hide drafts hides your drafts, but never one that needs you', async () => {
  const { view, shows, close } = await open()
  await view.press({ text: 'Hide drafts' })
  assert.ok(!view.find({ testId: 'api-501' }))
  assert.ok(view.find({ testId: 'api-498' }))
  assert.ok(view.find({ testId: 'dots-3' }))
  assert.ok(shows('3 hidden by filters'))
  await view.press({ text: 'Hide drafts' })
  assert.ok(view.find({ testId: 'api-501' }))
  await close()
})

test('Age filter hides your stale pull requests, not reviews or ones that need you', async () => {
  const { view, shows, close } = await open()
  await view.press({ text: '30d' })
  assert.ok(!view.find({ testId: 'api-455' }))
  assert.ok(view.find({ testId: 'dots-3' }))
  assert.ok(view.find({ testId: 'docs-12' }))
  assert.ok(shows('1 hidden by filters'))
  await view.press({ text: '7d' })
  assert.ok(!view.find({ testId: 'notes-11' }))
  assert.ok(view.find({ testId: 'docs-17' }))
  assert.ok(shows('2 hidden by filters'))
  // Pressing the selected one again turns it off
  await view.press({ text: '7d' })
  assert.ok(view.find({ testId: 'api-455' }))
  await close()
})

test('filters persist; a stored age no button offers is ignored', async () => {
  const kept = await open(ready(), { hideDrafts: true, hideOlderThan: '30' })
  assert.ok(kept.shows('3 hidden by filters'))
  assert.ok(!kept.view.find({ testId: 'api-455' }))
  await kept.close()

  const gone = await open(ready(), { hideOlderThan: '60' })
  assert.ok(gone.view.find({ testId: 'api-455' }))
  await gone.close()
})

test('opening fetches if stale; the button always fetches', async () => {
  const { view, asked, close } = await open()
  assert.deepEqual(asked, [120_000])
  await view.press({ label: 'Refresh' })
  assert.deepEqual(asked, [120_000, 0])
  await close()
})

test('a worker post redraws', async () => {
  const { view, close } = await open()
  await view.post('prs.changed', ready({ mine: [row('one-1', 'merge')] }))
  assert.ok(view.find({ testId: 'one-1' }))
  assert.ok(!view.find({ testId: 'api-482' }))
  await close()
})

test('a result after a timeout clears the failure', async () => {
  const { view, host, shows, close } = await open()
  host.respond('plugin.request', () => {
    throw hostError('timeout', 'the worker did not answer')
  })
  await view.press({ label: 'Refresh' })
  assert.ok(shows('the worker did not answer'))
  assert.ok(view.find({ testId: 'api-482' }))
  await view.post('prs.changed', ready())
  assert.ok(!shows('the worker did not answer'))
  await close()
})

test('a worker that dies mid-fetch leaves the button pressable', async () => {
  const { view, host, close } = await open()
  await view.post('prs.changed', ready({ fetchedAt: Date.now() - 60_000 }))
  host.respond('plugin.request', async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    throw hostError('unavailable', 'stopped')
  })
  const pressing = view.press({ label: 'Refresh' })
  await view.post('prs.changed', ready({ fetchedAt: Date.now() - 60_000, fetching: true }))
  await pressing
  await new Promise((resolve) => setTimeout(resolve, 500))
  await view.settled()
  assert.ok(view.find({ label: 'Refresh' }))
  await close()
})

test('a restarted worker does not blank the rows', async () => {
  const { view, close } = await open()
  await view.post('prs.changed', { ...STARTING, fetching: true })
  assert.ok(view.find({ testId: 'api-482' }))
  assert.ok(view.find({ label: 'Updating' }))
  await close()
})

test('before the first fetch, nothing reads as zero', async () => {
  const { view, shows, close } = await open({ ...STARTING, fetching: true })
  assert.ok(!shows('Nothing needs you'))
  assert.ok(view.find({ label: 'Loading pull requests' }))
  await close()
})

test('a failed fetch shows why and keeps earlier rows', async () => {
  const first = await open({ ...STARTING, status: 'problem', problem: 'gh is not signed in' })
  assert.ok(first.shows('gh is not signed in'))
  assert.ok(!first.shows('Nothing needs you'))
  await first.close()

  const later = await open(ready({ status: 'problem', problem: 'GitHub did not answer in time' }))
  assert.ok(later.shows('GitHub did not answer in time'))
  assert.ok(later.view.find({ testId: 'api-482' }))
  await later.view.press({ label: 'Dismiss' })
  assert.ok(!later.shows('GitHub did not answer in time'))
  await later.close()
})

test('a worker that is not running shows why', async () => {
  const host = mockHost({
    requests: {
      'prs.get': () => {
        throw hostError('unavailable', 'no worker')
      },
      'prs.refresh': () => {
        throw hostError('unavailable', 'no worker')
      },
    },
  })
  const view = await mount(panel, { host })
  // After one retry
  await new Promise((resolve) => setTimeout(resolve, 500))
  await view.settled()
  assert.equal(host.callsOf('plugin.request').length, 3)
  assert.ok(view.find({ text: /no worker/ }))
  await view.unmount()
})

test('a request cut off by a restart retries once, silently', async () => {
  const { view, host, shows, close } = await open()
  let asked = 0
  host.respond('plugin.request', () => {
    asked += 1
    if (asked === 1) throw hostError('unavailable', 'worker disconnected')
    return { output: ready({ mine: [row('one-1', 'merge')] }) }
  })
  await view.press({ label: 'Refresh' })
  await new Promise((resolve) => setTimeout(resolve, 500))
  await view.settled()
  assert.equal(asked, 2)
  assert.ok(view.find({ testId: 'one-1' }))
  assert.ok(!shows('worker disconnected'))
  await close()
})

test('reports unreadable and omitted PRs', async () => {
  const { shows, close } = await open(
    ready({
      warning: '1 pull request could not be read',
      omitted: 30,
    }),
  )
  assert.ok(shows('1 pull request could not be read'))
  assert.ok(shows('Only the most recent were checked. 30 more on GitHub'))
  await close()
})

test('Forgets seen marks for pull requests no longer listed', async () => {
  const { view, close } = await open(ready(), { seen: { gone: 1, 'web-91': 2 } })
  await view.post('prs.changed', ready())
  assert.deepEqual(view.persisted.plugin.seen, { 'web-91': 2 })
  await close()
})
