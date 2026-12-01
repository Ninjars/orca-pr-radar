// Each pull request's state and reason, as pure functions.
//
// GitHub's reviewDecision is not enough on its own: it is empty in repositories without required
// reviews, and stays CHANGES_REQUESTED after the author re-requests a review. So the state comes
// from each reviewer's latest opinion and the pending requests.

import type { MineState, ReviewState } from './protocol.ts'

export interface Reviewer {
  // null for a team the viewer cannot see
  name: string | null
  // A team's name can equal a user's login, so never compare names across kinds
  kind: 'user' | 'team' | 'bot'
}

export interface Review {
  login: string
  bot: boolean
  state: 'approved' | 'changes' | 'dismissed' | 'commented'
  // 0 when unknown
  at: number
}

export interface Comment {
  login: string
  bot: boolean
  at: number
}

export interface Thread {
  resolved: boolean
  starter: string | null
  last: Comment | null
}

export interface PullRequest {
  id: string
  number: number
  url: string
  title: string
  owner: string
  repo: string
  draft: boolean
  // The head branch; null when GitHub did not say
  branch: string | null
  updatedAt: number
  // null for a deleted account
  author: string | null
  mergeable: 'yes' | 'conflict' | 'unknown'
  checks: 'none' | 'passed' | 'failed' | 'running'
  decision: 'approved' | 'changes' | 'required' | null
  requested: Reviewer[]
  // Each reviewer's latest approve or request-changes; comment-only reviews left out
  opinions: Review[]
  // Each reviewer's latest review, comment-only included
  latest: Review[]
  unresolved: number
  // More threads than were read, so `unresolved` is a lower bound
  moreUnresolved: boolean
  viewerReview: Review['state'] | null
  viewerReviewedAt: number | null
  lastCommitAt: number | null
  // The latest conversation comments only
  comments: Comment[]
  threads: Thread[]
  // Something the state depends on could not be read in full
  incomplete: boolean
}

const SEPARATOR = ' · '
// More reviewers than this are counted, not named
const MAX_NAMES = 2

const join = (parts: (string | null)[]) => parts.filter((part) => part !== null).join(SEPARATOR)

/** "kato approved", "2 approved"; null for nobody. */
function did(people: Review[], verb: string): string | null {
  const [first] = people
  if (first === undefined) return null
  return `${people.length === 1 ? first.login : people.length} ${verb}`
}

/** "kato", "kato, core", "3 reviewers". Hidden teams go last, as a count. */
function namesOf(reviewers: Reviewer[]): string | null {
  if (reviewers.length === 0) return null
  if (reviewers.length > MAX_NAMES) return `${reviewers.length} reviewers`
  const names = reviewers.flatMap((reviewer) => reviewer.name ?? [])
  const hidden = reviewers.length - names.length
  if (hidden > 0) names.push(hidden === 1 ? 'a team' : `${hidden} teams`)
  return names.join(', ')
}

const NOT_FULLY_READ = 'Not fully read'
const doubt = (pr: PullRequest) => (pr.incomplete ? NOT_FULLY_READ : null)

// With data missing, "No checks" could be wrong
const checksNote = (pr: PullRequest) => doubt(pr) ?? CHECKS_NOTE[pr.checks]

function blockers(pr: PullRequest): string[] {
  const found: string[] = []
  if (pr.checks === 'failed') found.push('CI failed')
  if (pr.mergeable === 'conflict') found.push('Conflict')
  return found
}

const CHECKS_NOTE: Record<PullRequest['checks'], string> = {
  none: 'No checks',
  passed: 'CI passed',
  running: 'CI running',
  failed: 'CI failed',
}

export interface Verdict<S> {
  state: S
  note: string
}

const other = (comment: Comment | null, viewer: string | null): comment is Comment =>
  comment !== null && !comment.bot && comment.login !== viewer

/**
 * Unresolved threads where someone else spoke last. With `startedBy`, only the threads
 * that person started (a reviewer's own comments the author has answered).
 */
export function unansweredThreads(pr: PullRequest, viewer: string | null, startedBy?: string) {
  return pr.threads.filter(
    (thread) =>
      !thread.resolved &&
      other(thread.last, viewer) &&
      (startedBy === undefined || thread.starter === startedBy),
  ).length
}

/** Conversation comments from others since the author last spoke, reviewed or pushed. */
function newComments(pr: PullRequest, viewer: string | null): number {
  const own = pr.comments.filter((c) => c.login === viewer).map((c) => c.at)
  const since = Math.max(0, ...own, pr.viewerReviewedAt ?? 0, pr.lastCommitAt ?? 0)
  return pr.comments.filter((c) => other(c, viewer) && c.at > since).length
}

/** Latest activity by anyone other than the viewer or a bot (ms), for the "new" marker. */
export function othersActivityAt(pr: PullRequest, viewer: string): number | null {
  const times = [
    ...pr.comments.filter((c) => other(c, viewer)).map((c) => c.at),
    ...pr.threads.flatMap((t) => (other(t.last, viewer) ? [t.last.at] : [])),
    ...pr.latest.filter((r) => !r.bot && r.login !== viewer).map((r) => r.at),
    // ponytail: commit time stands in for push time; a push of old commits is missed
    ...(pr.author !== viewer && pr.lastCommitAt !== null ? [pr.lastCommitAt] : []),
  ].filter((at) => at > 0)
  return times.length === 0 ? null : Math.max(...times)
}

const pushedSinceReview = (pr: PullRequest) =>
  pr.viewerReviewedAt !== null && pr.lastCommitAt !== null && pr.lastCommitAt > pr.viewerReviewedAt

/** The first rule that matches, top to bottom, decides. */
export function mineVerdict(pr: PullRequest): Verdict<MineState> {
  const asked = new Set(pr.requested.filter((r) => r.kind !== 'team').map((r) => r.name))
  const notAsked = (review: Review) => !asked.has(review.login)

  // Changes requested by someone you have since re-requested are no longer your turn
  const objections = pr.opinions.filter((r) => r.state === 'changes' && notAsked(r))
  // Only the summary says changes, e.g. more reviewers than were read
  const changes = objections.length > 0 || (pr.decision === 'changes' && pr.requested.length === 0)
  const found = blockers(pr)
  const waiting = unansweredThreads(pr, pr.author) + newComments(pr, pr.author)
  const talk = waiting > 0 ? `${waiting} unanswered` : null

  if (changes) {
    const threads = `${pr.unresolved}${pr.moreUnresolved ? '+' : ''} unresolved`
    const detail = talk ?? (found.length === 0 && pr.unresolved > 0 ? threads : null)
    return { state: 'fix', note: join(['Changes requested', ...found, detail, doubt(pr)]) }
  }
  // Comments waiting for a reply count even on a draft; failing CI or a conflict outranks them
  if (talk !== null) {
    const state = found.length > 0 && !pr.draft ? 'fix' : 'reply'
    return { state, note: join([talk, pr.draft ? 'Draft' : null, ...found, doubt(pr)]) }
  }
  // Failing CI and conflicts are normal on a draft
  if (pr.draft) return { state: 'todo', note: join(['Draft', ...found, doubt(pr)]) }
  if (found.length > 0) return { state: 'fix', note: join([...found, doubt(pr)]) }

  const approvals = pr.opinions.filter((r) => r.state === 'approved' && notAsked(r))
  const approved =
    pr.decision === 'approved' ||
    // No required reviews: approved once nobody else is still asked
    (pr.decision === null && approvals.length > 0 && pr.requested.length === 0)
  // Unread data might hide a change request or failure, so never say Merge
  if (approved && !pr.incomplete) return { state: 'merge', note: CHECKS_NOTE[pr.checks] }

  const running = pr.checks === 'running' ? CHECKS_NOTE.running : null
  const opined = new Set(pr.opinions.map((r) => r.login))
  // Bots review unasked, so their comment-only reviews do not count
  const comments = pr.latest.filter(
    (r) =>
      r.state === 'commented' &&
      !r.bot &&
      r.login !== pr.author &&
      notAsked(r) &&
      !opined.has(r.login),
  )
  if (pr.requested.length > 0) {
    const names = namesOf(pr.requested)
    const progress = did(approvals, 'approved')
    const note = progress ? [progress, names] : [names, running]
    return { state: 'waiting', note: join([...note, doubt(pr)]) }
  }
  if (comments.length > 0) {
    return { state: 'waiting', note: join([did(comments, 'commented'), running, doubt(pr)]) }
  }
  // Approved, but short of the required count with nobody else asked
  if (approvals.length > 0) {
    return {
      state: 'todo',
      note: join([did(approvals, 'approved'), doubt(pr) ?? 'More reviews needed']),
    }
  }
  return { state: 'todo', note: checksNote(pr) }
}

// Blockers on someone else's PR are theirs to fix: they go in the note, not the state
function reviewNote(pr: PullRequest, viewer: string, lead: (string | null)[] = []): string {
  const replies = unansweredThreads(pr, viewer, viewer)
  return join([
    ...lead,
    replies > 0 ? `${replies} repl${replies === 1 ? 'y' : 'ies'}` : null,
    pushedSinceReview(pr) ? 'New commits' : null,
    `by ${pr.author ?? 'ghost'}`,
    pr.draft ? 'Draft' : null,
    ...blockers(pr),
    doubt(pr),
  ])
}

export const reviewedBefore = (pr: PullRequest) =>
  pr.viewerReview !== null || pr.viewerReviewedAt !== null

export function requestedVerdict(pr: PullRequest, viewer: string): Verdict<ReviewState> {
  const again = reviewedBefore(pr) ? 'Re-requested' : null
  return { state: 'review', note: reviewNote(pr, viewer, [again]) }
}

/** Your turn on replies to your threads; theirs after your changes or comments; null once approved. */
export function reviewedVerdict(pr: PullRequest, viewer: string): Verdict<ReviewState> | null {
  if (unansweredThreads(pr, viewer, viewer) > 0) {
    return { state: 'review', note: reviewNote(pr, viewer) }
  }
  const opinion = pr.opinions.find((r) => r.login === viewer)?.state ?? pr.viewerReview
  if (opinion !== 'changes' && opinion !== 'commented') return null
  return { state: 'waiting', note: reviewNote(pr, viewer) }
}
