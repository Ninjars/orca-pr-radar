import {
  mineVerdict,
  othersActivityAt,
  type PullRequest,
  requestedVerdict,
  reviewedBefore,
  reviewedVerdict,
  unansweredThreads,
} from './classify.ts'
import type { GitHub } from './gh.ts'
import {
  DETAILS_BATCH,
  DETAILS_QUERY,
  type Details,
  PAGE_SIZE,
  parseDetails,
  parsePage,
  QUERY,
  searchesFor,
} from './github.ts'
import type { MineState, PrRow, PrsState, ReviewState } from './protocol.ts'

// Per search; anything older is only counted
const MAX_PAGES = 4
export const MAX_ROWS = MAX_PAGES * PAGE_SIZE

export interface Collected extends Pick<PrsState, 'mine' | 'reviews' | 'omitted' | 'warning'> {
  // GitHub had not finished computing some conflicts
  unsettled: boolean
  // Stands in for still-unknown values on the next fetch
  mergeable: Map<string, PullRequest['mergeable']>
  details: DetailsCache
}

export type DetailsCache = Map<string, { updatedAt: number; fetchedAt: number; details: Details }>

// Resolving a thread may not bump a PR's updatedAt, so cached details also expire
const DETAILS_MAX_AGE_MS = 10 * 60 * 1000

/** Threads and comments for each PR, fetched only for PRs that changed since they were cached. */
async function detailsFor(
  github: GitHub,
  prs: PullRequest[],
  cache: DetailsCache,
): Promise<DetailsCache> {
  const now = Date.now()
  const next: DetailsCache = new Map()
  const stale = new Set<string>()
  for (const pr of prs) {
    const cached = cache.get(pr.id)
    if (
      cached &&
      cached.updatedAt === pr.updatedAt &&
      now - cached.fetchedAt < DETAILS_MAX_AGE_MS
    ) {
      next.set(pr.id, cached)
    } else stale.add(pr.id)
  }
  const ids = [...stale]
  for (let i = 0; i < ids.length; i += DETAILS_BATCH) {
    const found = parseDetails(
      await github.graphql(DETAILS_QUERY, { ids: ids.slice(i, i + DETAILS_BATCH) }),
    )
    for (const pr of prs) {
      const details = found.get(pr.id)
      if (details) next.set(pr.id, { updatedAt: pr.updatedAt, fetchedAt: now, details })
    }
  }
  return next
}

interface Found {
  viewer: string
  prs: PullRequest[]
  omitted: number
  unreadable: number
  errors: string[]
}

async function search(github: GitHub, q: string, stop: AbortSignal): Promise<Found> {
  const found: Found = { viewer: '', prs: [], omitted: 0, unreadable: 0, errors: [] }
  const seen = new Set<string>()
  let after: string | null = null
  let total = 0
  let read = 0
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = parsePage(await github.graphql(QUERY, { q, after }))
    // Another search failed, so this one's result is thrown away
    if (stop.aborted) return found
    found.viewer = result.viewer
    found.unreadable += result.unreadable
    found.errors.push(...result.errors)
    read += result.prs.length + result.unreadable
    total = result.total
    // An update between pages can return the same PR twice
    for (const pr of result.prs) {
      if (seen.has(pr.id)) continue
      seen.add(pr.id)
      found.prs.push(pr)
    }
    after = result.next
    if (after === null) return found
  }
  found.omitted = Math.max(0, total - read)
  return found
}

function rowOf<S extends string>(
  pr: PullRequest,
  viewer: string,
  verdict: { state: S; note: string },
  headline = verdict.note,
): PrRow<S> {
  return {
    headline,
    id: pr.id,
    url: pr.url,
    number: pr.number,
    repo: pr.owner === viewer ? pr.repo : `${pr.owner}/${pr.repo}`,
    title: pr.title,
    note: verdict.note,
    updatedAt: pr.updatedAt,
    draft: pr.draft,
    branch: pr.branch,
    workspaceId: null,
    projectId: null,
    state: verdict.state,
    attention: ['fix', 'reply', 'review'].includes(verdict.state),
    activityAt: othersActivityAt(pr, viewer),
    // Not the note for a review row: it carries CI state, which must not notify again
    alertKey:
      verdict.state === 'review'
        ? `review:${pr.viewerReviewedAt ?? 0}:${unansweredThreads(pr, viewer, viewer)}`
        : verdict.note,
    submitted:
      pr.author === viewer
        ? pr.latest.flatMap((r) =>
            r.bot || r.login === viewer || r.at === 0 || r.state === 'dismissed'
              ? []
              : [{ login: r.login, state: r.state, at: r.at }],
          )
        : [],
  }
}

function warningOf(all: Found[]): string | null {
  const unreadable = all.reduce((sum, found) => sum + found.unreadable, 0)
  const reason = all.flatMap((found) => found.errors)[0] ?? null
  if (unreadable === 0) return reason
  const count = `${unreadable} pull request${unreadable === 1 ? '' : 's'} could not be read`
  return reason === null ? count : `${count}. ${reason}`
}

const newestFirst = (a: PrRow, b: PrRow) => b.updatedAt - a.updatedAt

export async function collect(
  github: GitHub,
  qualifiers: readonly string[],
  known: ReadonlyMap<string, PullRequest['mergeable']> = new Map(),
  cached: DetailsCache = new Map(),
): Promise<Collected> {
  const queries = searchesFor(qualifiers)
  const stop = new AbortController()
  const searching = [queries.mine, queries.requested, queries.reviewed].map((q) =>
    search(github, q, stop.signal).catch((error: unknown) => {
      stop.abort()
      throw error
    }),
  )
  // Let the others finish even on a failure, or they overlap the next fetch
  await Promise.allSettled(searching)
  const [mine, requested, reviewed] = (await Promise.all(searching)) as [Found, Found, Found]
  const details = await detailsFor(github, [...mine.prs, ...requested.prs, ...reviewed.prs], cached)

  const mergeable: Collected['mergeable'] = new Map()
  let unsettled = false
  // GitHub computes conflicts lazily, after being asked; use the last known value meanwhile
  const settle = (raw: PullRequest): PullRequest => {
    const pr = { ...raw, ...details.get(raw.id)?.details }
    if (pr.mergeable === 'unknown') unsettled = true
    const value = pr.mergeable === 'unknown' ? (known.get(pr.id) ?? 'unknown') : pr.mergeable
    mergeable.set(pr.id, value)
    return { ...pr, mergeable: value }
  }

  const mineRows: PrRow<MineState>[] = mine.prs
    .map(settle)
    .map((pr) => rowOf(pr, mine.viewer, mineVerdict(pr)))
  const reviewRows: PrRow<ReviewState>[] = requested.prs.map(settle).map((pr) => {
    const verdict = requestedVerdict(pr, requested.viewer)
    // A first request's note is only "by <author>"; say what happened
    const lead = reviewedBefore(pr) ? verdict.note : `Review requested · ${verdict.note}`
    return rowOf(pr, requested.viewer, verdict, lead)
  })
  const asked = new Set(reviewRows.map((row) => row.id))
  for (const raw of reviewed.prs) {
    // A re-request between the two searches puts it in both
    if (asked.has(raw.id)) continue
    // Settle only rows that are shown, so a hidden PR's unknown conflict state forces no refetch
    if (reviewedVerdict({ ...raw, ...details.get(raw.id)?.details }, reviewed.viewer) === null)
      continue
    const pr = settle(raw)
    const verdict = reviewedVerdict(pr, reviewed.viewer)
    if (verdict !== null) reviewRows.push(rowOf(pr, reviewed.viewer, verdict))
  }

  return {
    mine: mineRows.sort(newestFirst),
    reviews: reviewRows.sort(newestFirst),
    omitted: mine.omitted + requested.omitted + reviewed.omitted,
    warning: warningOf([mine, requested, reviewed]),
    unsettled,
    mergeable,
    details,
  }
}
