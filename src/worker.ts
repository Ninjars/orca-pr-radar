// Fetches on a timer and on the panel's request, keeps the result, and drives the status bar
// and notifications.

import type { OrcaWorkerApi } from 'orca/worker'
import { focusBrowserTab } from './browser.ts'
import { type Collected, collect } from './collect.ts'
import { createGh, type GitHub } from './gh.ts'
import { parseTargets } from './github.ts'
import type { PrRow, PrsState } from './protocol.ts'
import { toOneLine } from './text.ts'

const MESSAGE_MAX = 300
// Wait before the one re-fetch for conflicts GitHub had not computed yet
const DEFAULT_SETTLE_MS = 4000
// Three searches per fetch: far under GitHub's rate limits
const POLL_MS = 2 * 60 * 1000
// Orca's limit for a panel post is 256 KiB
const POST_MAX_BYTES = 240 * 1024

const STARTING: PrsState = {
  status: 'starting',
  problem: null,
  warning: null,
  mine: [],
  reviews: [],
  omitted: 0,
  fetchedAt: null,
  fetching: false,
}

export type Connect = (command: string) => GitHub

export interface Worker {
  dispose(): void
}

export interface WorkerOptions {
  settleMs?: number
  // Off when unset, so tests fetch only when asked
  pollMs?: number
  focusTab?: (url: string) => Promise<boolean>
}

const STATUS_ID = 'prs'
const NOTIFY_MAX_LINES = 5
// Orca refuses a longer tooltip, and with it the whole status bar update
const TOOLTIP_MAX = 256

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`

// Keyed by reason, so a new reason on the same PR counts as new
const attentionOf = (state: PrsState): Map<string, PrRow> =>
  new Map(
    [...state.mine, ...state.reviews]
      .filter((r) => r.attention)
      .map((r) => [`${r.id}:${r.alertKey}`, r]),
  )

const VERB = { approved: 'approved', changes: 'requested changes', commented: 'commented' }

const newestReviews = (state: PrsState) =>
  new Map(state.mine.map((row) => [row.id, Math.max(0, ...row.submitted.map((r) => r.at))]))

const messageOf = (error: unknown) =>
  toOneLine(error instanceof Error ? error.message : String(error), MESSAGE_MAX)

export function createWorker(
  orca: OrcaWorkerApi,
  connect: Connect,
  options: WorkerOptions = {},
): Worker {
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS
  const focusTab = options.focusTab ?? focusBrowserTab
  let state = STARTING
  let disposed = false
  // Bumped on a settings change, so a fetch started under the old settings is dropped
  let generation = 0
  let github: GitHub | null = null
  let running: Promise<void> | null = null
  let known: Collected['mergeable'] = new Map()
  let cached: Collected['details'] = new Map()
  let stopWaiting: () => void = () => undefined
  // null until the first fetch, so what is already true at startup does not notify
  let noticed: Set<string> | null = null
  let reviewedAt = new Map<string, number>()

  const publish = (next: Partial<PrsState>) => {
    state = { ...state, ...next }
    // Too big to post; the panel still gets it as the prs.refresh answer (1 MiB limit)
    if (Buffer.byteLength(JSON.stringify(state)) > POST_MAX_BYTES) return
    orca.panels.post('prs.changed', state)
  }

  const setting = async (key: string): Promise<string> => {
    const value = await orca.settings.get(key)
    return typeof value === 'string' ? value : ''
  }

  const logFailure = (what: string) => (error: unknown) =>
    orca.log(`${what} failed: ${messageOf(error)}`)

  const announce = async () => {
    const now = attentionOf(state)
    const count = new Set([...now.values()].map((row) => row.id)).size
    void orca.host
      .call('statusBar.update', {
        id: STATUS_ID,
        text: count === 0 ? 'PRs' : count === 1 ? '1 PR needs you' : `${count} PRs need you`,
        tone: count === 0 ? 'neutral' : 'warning',
        tooltip: clip(
          [...now.values()].map((row) => `${row.repo} #${row.number}: ${row.note}`).join('\n') ||
            'Nothing needs you',
          TOOLTIP_MAX,
        ),
      })
      .catch(logFailure('statusBar.update'))
    const primed = noticed !== null
    const fresh = [...now].filter(([key]) => !noticed?.has(key)).map(([, row]) => row)
    // Only on PRs seen before; one in `fresh` is already announced, with its reason
    const reviews = state.mine.flatMap((row) => {
      const before = reviewedAt.get(row.id)
      if (before === undefined || fresh.includes(row)) return []
      return row.submitted.filter((r) => r.at > before).map((r) => ({ row, review: r }))
    })
    noticed = new Set(now.keys())
    reviewedAt = newestReviews(state)
    if (!primed) return
    const events = [
      ...fresh.map((row) => ({ lead: row.headline, row })),
      ...reviews.map(({ row, review }) => ({ lead: `${review.login} ${VERB[review.state]}`, row })),
    ]
    if (events.length === 0 || (await orca.settings.get('notify')) === false) return
    const [only] = events
    const lines = events.map(({ lead, row }) => `${lead} · ${row.repo} · ${row.title}`)
    void orca.host
      .call('notifications.show', {
        title: events.length === 1 && only ? only.lead : `${events.length} pull request updates`,
        body:
          events.length === 1 && only
            ? `${only.row.repo} · ${only.row.title}`
            : [...lines.slice(0, NOTIFY_MAX_LINES), lines.length > NOTIFY_MAX_LINES ? '…' : null]
                .filter((line) => line !== null)
                .join('\n'),
      })
      .catch(logFailure('notifications.show'))
  }

  const wait = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, settleMs)
      stopWaiting = () => {
        clearTimeout(timer)
        resolve()
      }
    })

  /** true when some conflicts were not computed yet. */
  const fetchOnce = async (current: () => boolean): Promise<boolean> => {
    const { qualifiers, invalid } = parseTargets(await setting('targets'))
    // Showing everything would surprise someone who meant to narrow it down
    if (invalid.length > 0 && qualifiers.length === 0) {
      throw new Error(`Could not read the targets setting: ${invalid.join(', ')}`)
    }
    const command = await setting('command')
    if (command.includes('\0')) throw new Error('The path of the gh command is invalid')
    if (!current()) return false
    github ??= connect(command)
    const { mergeable, unsettled, details, ...found } = await collect(
      github,
      qualifiers,
      known,
      cached,
    )
    if (!current()) return false
    known = mergeable
    cached = details
    const ignored = invalid.length > 0 ? `Ignored targets: ${invalid.join(', ')}` : null
    const warnings = [ignored, found.warning].filter((text) => text !== null)
    publish({
      ...found,
      status: 'ready',
      problem: null,
      warning: warnings.length > 0 ? toOneLine(warnings.join('. '), MESSAGE_MAX) : null,
      fetchedAt: Date.now(),
    })
    // The rows are fetched; a notification failure must not turn that into a problem
    await announce().catch(logFailure('announce'))
    return unsettled
  }

  const run = async (): Promise<void> => {
    const mine = generation
    const current = () => !disposed && generation === mine
    publish({ fetching: true })
    try {
      if (await fetchOnce(current)) {
        await wait()
        if (current()) await fetchOnce(current)
      }
    } catch (error) {
      if (!current()) return
      orca.log(`Could not fetch: ${messageOf(error)}`)
      // Earlier rows stay; the panel flags them as stale
      publish({ status: 'problem', problem: messageOf(error) })
    } finally {
      if (current()) publish({ fetching: false })
    }
  }

  /** Joins a fetch already running. */
  const refresh = (): Promise<void> => {
    if (running !== null) return running
    const started: Promise<void> = run().finally(() => {
      if (running === started) running = null
    })
    running = started
    return started
  }

  const stopCurrent = () => {
    generation += 1
    stopWaiting()
    github?.dispose()
    github = null
    running = null
  }

  const disposables = [
    orca.panels.handle('prs.get', () => state),
    orca.panels.handle('prs.refresh', async (input) => {
      const maxAgeMs = Number(input?.maxAgeMs)
      const age = state.fetchedAt === null ? Number.POSITIVE_INFINITY : Date.now() - state.fetchedAt
      // A clock that went backwards does not count as fresh
      const fresh = state.status === 'ready' && age >= 0 && age < maxAgeMs
      if (!fresh || running !== null) await refresh()
      return state
    }),
    // Any failure (permission denied, a browser that did not answer) means the panel opens a new tab
    orca.panels.handle('prs.focus', (input) =>
      focusTab(String(input?.url)).catch((error: unknown) => {
        orca.log(`Could not look for an open tab: ${messageOf(error)}`)
        return false
      }),
    ),
    orca.settings.onDidChange((change) => {
      if (change.key === 'notify') return
      stopCurrent()
      known = new Map()
      cached = new Map()
      noticed = null
      reviewedAt = new Map()
      state = STARTING
      void refresh()
    }),
  ]

  const poll =
    options.pollMs === undefined ? null : setInterval(() => void refresh(), options.pollMs)
  if (poll !== null) void refresh()

  return {
    dispose() {
      disposed = true
      if (poll !== null) clearInterval(poll)
      for (const disposable of disposables) disposable.dispose()
      stopCurrent()
    },
  }
}

let active: Worker | null = null

export default function activate(orca: OrcaWorkerApi): void {
  active = createWorker(orca, (command) => createGh({ command }), { pollMs: POLL_MS })
}

export function deactivate(): void {
  active?.dispose()
  active = null
}
