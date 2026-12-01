// The contract between the panel and the worker; both import this file.

export type MineState = 'fix' | 'reply' | 'todo' | 'waiting' | 'merge'
export type ReviewState = 'review' | 'waiting'

export interface PrRow<S extends string = string> {
  id: string
  url: string
  // The owner is left out for your own repositories
  repo: string
  number: number
  title: string
  // Why it is in this state, or who it waits for
  note: string
  updatedAt: number
  draft: boolean
  // The head branch, and the Orca workspace that has it checked out
  branch: string | null
  workspaceId: string | null
  // The local Orca project of its repository, to make a workspace in
  projectId: string | null
  state: S
  // The viewer's turn: a fix, comments to answer, a review requested, or replies to their review
  attention: boolean
  // Latest activity by someone else, for the "New" marker
  activityAt: number | null
  // What a notification about it leads with
  headline: string
  // Changes only when the reason it needs the viewer changes, so each reason notifies once
  alertKey: string
  // Each other person's latest review, bots left out. Your own pull requests only
  submitted: { login: string; state: 'approved' | 'changes' | 'commented'; at: number }[]
}

export interface PrsState {
  // starting: nothing fetched yet; problem: the last fetch failed, earlier rows are kept
  status: 'starting' | 'ready' | 'problem'
  problem: string | null
  // Fetched, with something to say (e.g. some pull requests could not be read)
  warning: string | null
  mine: PrRow<MineState>[]
  reviews: PrRow<ReviewState>[]
  // Beyond the page limit, so not fetched
  omitted: number
  fetchedAt: number | null
  fetching: boolean
}

// How long the worker waits for the browsers, long enough to answer macOS's Automation prompt.
// The panel waits a little longer, so it never opens a second tab while the script still runs
export const FOCUS_TIMEOUT_MS = 30_000
// Fetching the branch, then checking out what may be a large repository; together within the
// 120 s Orca lets a panel wait for its worker
export const FETCH_TIMEOUT_MS = 30_000
export const CREATE_TIMEOUT_MS = 80_000
export const PANEL_REQUEST_MAX_MS = 120_000

declare module 'orca' {
  interface PluginRequests {
    /** What the worker has now, without fetching. */
    'prs.get': { output: PrsState }
    /** Fetches unless the last fetch is younger than maxAgeMs. */
    'prs.refresh': { input: { maxAgeMs: number }; output: PrsState }
    /** Brings forward a browser tab already showing url; false when there is none. */
    'prs.focus': { input: { url: string }; output: boolean }
    /** Shows a row's Orca workspace, as clicking it in the sidebar does. */
    'prs.openWorkspace': { input: { workspaceId: string }; output: { opened: true } }
    /** Makes a workspace on the row's branch in its local project, links the PR and shows it. */
    'prs.createWorkspace': { input: { id: string }; output: { created: true } }
  }
  interface PluginPanelEvents {
    'prs.changed': PrsState
  }
}
