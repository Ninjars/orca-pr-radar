// The search query, and reading its answer into PullRequests.
// Trusts nothing about the answer's shape: a node it cannot read is counted as unreadable.

import type { Comment, PullRequest, Review, Reviewer, Thread } from './classify.ts'
import { toOneLine } from './text.ts'

export const PAGE_SIZE = 50
// Hundreds of rows go to the panel in one message
const TITLE_MAX = 120

export const QUERY = `query($q: String!, $after: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: ${PAGE_SIZE}, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number title url isDraft updatedAt mergeable reviewDecision headRefName
        author { login }
        repository { name owner { login } }
        reviewRequests(first: 50) {
          totalCount
          nodes {
            requestedReviewer {
              __typename
              ... on User { login }
              ... on Bot { login }
              ... on Mannequin { login }
              ... on Team { name }
            }
          }
        }
        latestOpinionatedReviews(first: 50) { totalCount nodes { state submittedAt author { __typename login } } }
        latestReviews(first: 50) { totalCount nodes { state submittedAt author { __typename login } } }
        viewerLatestReview { state submittedAt }
        commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
      }
    }
  }
}`

// GitHub charges a query by the most nodes it could return, and the per-thread comments
// multiply fast (50 PRs x 50 threads x 2). So they are fetched apart, for changed PRs only.
export const DETAILS_BATCH = 10
export const DETAILS_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id
      reviewThreads(first: 50) {
        totalCount
        nodes {
          isResolved
          first: comments(first: 1) { nodes { author { login } } }
          last: comments(last: 1) { nodes { createdAt author { __typename login } } }
        }
      }
      comments(last: 20) { nodes { createdAt author { __typename login } } }
    }
  }
}`

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const objectOf = (value: unknown): Json => (isObject(value) ? value : {})
const listOf = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : [])
const stringOf = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null
const nodesOf = (value: unknown): Json[] => listOf(objectOf(value).nodes)

/** Whether a connection was read in full: missing or cut off is not the same as empty. */
function complete(value: unknown): boolean {
  const { nodes, totalCount } = objectOf(value)
  return Array.isArray(nodes) && typeof totalCount === 'number' && totalCount <= nodes.length
}

function reviewStateOf(value: unknown): Review['state'] | null {
  switch (value) {
    case 'APPROVED':
      return 'approved'
    case 'CHANGES_REQUESTED':
      return 'changes'
    case 'DISMISSED':
      return 'dismissed'
    case 'COMMENTED':
      return 'commented'
    default:
      // PENDING: a draft review not submitted yet
      return null
  }
}

const timeOf = (value: unknown): number | null => {
  const at = Date.parse(stringOf(value) ?? '')
  return Number.isFinite(at) ? at : null
}

function reviewsOf(value: unknown): Review[] {
  return nodesOf(value).flatMap((node) => {
    const state = reviewStateOf(node.state)
    if (state === null) return []
    const author = objectOf(node.author)
    const login = stringOf(author.login) ?? 'ghost'
    return [{ login, bot: author.__typename === 'Bot', state, at: timeOf(node.submittedAt) ?? 0 }]
  })
}

function commentOf(node: Json | undefined): Comment | null {
  const at = timeOf(node?.createdAt)
  if (node === undefined || at === null) return null
  const author = objectOf(node.author)
  return { login: stringOf(author.login) ?? 'ghost', bot: author.__typename === 'Bot', at }
}

const commentsOf = (value: unknown): Comment[] =>
  nodesOf(value).flatMap((node) => commentOf(node) ?? [])

function threadsOf(value: unknown): Thread[] {
  return nodesOf(value).map((node) => ({
    resolved: node.isResolved !== false,
    starter: stringOf(objectOf(nodesOf(node.first)[0]?.author).login),
    last: commentOf(nodesOf(node.last)[0]),
  }))
}

function reviewersOf(value: unknown): Reviewer[] {
  const found = new Map<string, Reviewer>()
  nodesOf(value).forEach((node, index) => {
    const reviewer = objectOf(node.requestedReviewer)
    const name = stringOf(reviewer.login) ?? stringOf(reviewer.name)
    // A team the viewer cannot see arrives as null; it is still a pending request
    if (name === null) {
      found.set(`hidden:${index}`, { name: null, kind: 'team' })
      return
    }
    const kind =
      reviewer.__typename === 'Team' ? 'team' : reviewer.__typename === 'Bot' ? 'bot' : 'user'
    // GitHub can list the same reviewer twice
    found.set(`${kind}:${name}`, { name, kind })
  })
  return [...found.values()]
}

function checksOf(commits: unknown): PullRequest['checks'] {
  const [last] = nodesOf(commits)
  switch (objectOf(objectOf(last?.commit).statusCheckRollup).state) {
    case 'SUCCESS':
      return 'passed'
    case 'FAILURE':
    case 'ERROR':
      return 'failed'
    case 'PENDING':
    case 'EXPECTED':
      return 'running'
    default:
      return 'none'
  }
}

function decisionOf(value: unknown): PullRequest['decision'] {
  if (value === 'APPROVED') return 'approved'
  if (value === 'CHANGES_REQUESTED') return 'changes'
  return value === 'REVIEW_REQUIRED' ? 'required' : null
}

function mergeableOf(value: unknown): PullRequest['mergeable'] {
  if (value === 'MERGEABLE') return 'yes'
  return value === 'CONFLICTING' ? 'conflict' : 'unknown'
}

export type Details = Pick<PullRequest, 'threads' | 'comments' | 'unresolved' | 'moreUnresolved'>

/** Empty when the node has no threads or comments at all: the search leaves them out. */
function detailsOf(node: Json): Details {
  const threads = threadsOf(node.reviewThreads)
  return {
    threads,
    comments: commentsOf(node.comments),
    unresolved: threads.filter((thread) => !thread.resolved).length,
    moreUnresolved: node.reviewThreads !== undefined && !complete(node.reviewThreads),
  }
}

/** The details of each pull request GitHub returned, by id. */
export function parseDetails(text: string): Map<string, Details> {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error('GitHub answered with something that is not JSON')
  }
  const nodes = objectOf(objectOf(body).data).nodes
  if (!Array.isArray(nodes)) {
    const reason =
      stringOf(listOf(objectOf(body).errors)[0]?.message) ?? stringOf(objectOf(body).message)
    throw new Error(reason === null ? 'GitHub answered in an unexpected form' : `GitHub: ${reason}`)
  }
  const found = new Map<string, Details>()
  for (const node of listOf(nodes)) {
    const id = stringOf(node.id)
    if (id !== null) found.set(id, detailsOf(node))
  }
  return found
}

/** null when the node is not a usable pull request; `failed` when GitHub errored on part of it. */
export function pullRequestOf(node: Json, failed = false): PullRequest | null {
  const repository = objectOf(node.repository)
  const id = stringOf(node.id)
  const url = stringOf(node.url)
  const repo = stringOf(repository.name)
  const owner = stringOf(objectOf(repository.owner).login)
  const updatedAt = Date.parse(stringOf(node.updatedAt) ?? '')
  if (id === null || url === null || repo === null || owner === null) return null
  if (typeof node.number !== 'number' || !Number.isFinite(updatedAt)) return null
  // Pressing a row opens this URL in the browser
  if (!url.startsWith('https://')) return null
  return {
    id,
    number: node.number,
    url,
    title: toOneLine(stringOf(node.title) ?? '', TITLE_MAX),
    owner,
    repo,
    draft: node.isDraft === true,
    branch: stringOf(node.headRefName),
    updatedAt,
    author: stringOf(objectOf(node.author).login),
    mergeable: mergeableOf(node.mergeable),
    checks: checksOf(node.commits),
    decision: decisionOf(node.reviewDecision),
    requested: reviewersOf(node.reviewRequests),
    opinions: reviewsOf(node.latestOpinionatedReviews),
    latest: reviewsOf(node.latestReviews),
    viewerReview: reviewStateOf(objectOf(node.viewerLatestReview).state),
    viewerReviewedAt: timeOf(objectOf(node.viewerLatestReview).submittedAt),
    lastCommitAt: timeOf(objectOf(nodesOf(node.commits)[0]?.commit).committedDate),
    ...detailsOf(node),
    incomplete:
      failed ||
      !complete(node.reviewRequests) ||
      !complete(node.latestOpinionatedReviews) ||
      !complete(node.latestReviews),
  }
}

export interface Page {
  viewer: string
  total: number
  // Cursor for the next page
  next: string | null
  prs: PullRequest[]
  unreadable: number
  // Also set on a partial answer
  errors: string[]
}

/**
 * Indexes of the nodes GitHub failed to read part of: a failed field arrives as null, which looks
 * like an empty one. A requested reviewer's name is the exception, read as a hidden team.
 */
function failedNodes(errors: Json[]): Set<number> {
  const failed = new Set<number>()
  for (const { path } of errors) {
    if (!Array.isArray(path) || path[0] !== 'search' || path[1] !== 'nodes') continue
    if (path.includes('requestedReviewer')) continue
    if (typeof path[2] === 'number') failed.add(path[2])
  }
  return failed
}

/** Throws, with a reason for the user, when nothing usable came back. */
export function parsePage(text: string): Page {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error('GitHub answered with something that is not JSON')
  }
  const reported = listOf(objectOf(body).errors)
  const errors = reported.flatMap((error) => stringOf(error.message) ?? [])
  const data = objectOf(objectOf(body).data)
  const viewer = stringOf(objectOf(data.viewer).login)
  const search = objectOf(data.search)
  if (viewer === null || !Array.isArray(search.nodes)) {
    // A bad token gets a bare `message`, not `errors`
    const reason = errors[0] ?? stringOf(objectOf(body).message)
    throw new Error(reason === null ? 'GitHub answered in an unexpected form' : `GitHub: ${reason}`)
  }
  const prs: PullRequest[] = []
  let unreadable = 0
  const failed = failedNodes(reported)
  search.nodes.forEach((node: unknown, index) => {
    const pr = isObject(node) ? pullRequestOf(node, failed.has(index)) : null
    if (pr === null) unreadable += 1
    else prs.push(pr)
  })
  const info = objectOf(search.pageInfo)
  return {
    viewer,
    total: typeof search.issueCount === 'number' ? search.issueCount : prs.length,
    next: info.hasNextPage === true ? stringOf(info.endCursor) : null,
    prs,
    unreadable,
    errors,
  }
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/
const REPO = /^[A-Za-z0-9._-]+$/

export interface Targets {
  // Empty means everything
  qualifiers: string[]
  invalid: string[]
}

/**
 * `owner`, `owner/*` or `owner/repo`, separated by spaces, commas or new lines. They go straight
 * into the search query, so only a strict character set passes.
 */
export function parseTargets(text: string): Targets {
  const targets: Targets = { qualifiers: [], invalid: [] }
  for (const item of text.split(/[\s,]+/).filter((part) => part !== '')) {
    const [owner = '', repo, ...rest] = item.split('/')
    if (!OWNER.test(owner) || rest.length > 0) targets.invalid.push(item)
    else if (repo === undefined || repo === '*') targets.qualifiers.push(`user:${owner}`)
    else if (REPO.test(repo)) targets.qualifiers.push(`repo:${owner}/${repo}`)
    else targets.invalid.push(item)
  }
  return targets
}

const BASE = 'is:pr is:open archived:false sort:updated-desc'

export function searchesFor(qualifiers: readonly string[]) {
  const of = (condition: string) => [BASE, condition, ...qualifiers].join(' ')
  return {
    mine: of('author:@me'),
    requested: of('review-requested:@me -author:@me'),
    reviewed: of('reviewed-by:@me -review-requested:@me -author:@me'),
  }
}
