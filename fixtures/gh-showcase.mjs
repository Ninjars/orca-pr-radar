#!/usr/bin/env node
// A fake gh for the README and catalog screenshots: two repositories, one with a PR in every state.
// All people, organizations and pull requests are made up.

import { answer, comments, prNode, requested, reviewed, searchOnly } from './samples.ts'

const MIN = 60 * 1000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const ago = (ms) => new Date(Date.now() - ms).toISOString()

const by = (login) => ({ author: { login } })
const pr = (place, age, title, overrides = {}) =>
  prNode(place, { updatedAt: ago(age), title, ...overrides })
const commit = (age, state = 'SUCCESS') => ({
  nodes: [{ commit: { committedDate: ago(age), statusCheckRollup: state && { state } } }],
})
const thread = (starter, last, age) => ({
  isResolved: false,
  first: { nodes: [{ author: { login: starter } }] },
  last: { nodes: [{ createdAt: ago(age), author: { __typename: 'User', login: last } }] },
})
const threads = (...list) => ({ totalCount: list.length, nodes: list })
const reviews = (...list) => ({
  totalCount: list.length,
  nodes: list.map(([login, state, age]) => ({
    state,
    submittedAt: ago(age),
    author: { __typename: 'User', login },
  })),
})

const MINE = [
  pr('acme/storefront#1287', 25 * MIN, 'Move checkout to the new payments API', {
    reviewDecision: 'CHANGES_REQUESTED',
    commits: commit(1 * DAY),
    latestOpinionatedReviews: reviews(['priya', 'CHANGES_REQUESTED', 25 * MIN]),
    latestReviews: reviews(['priya', 'CHANGES_REQUESTED', 25 * MIN]),
    reviewThreads: threads(thread('priya', 'priya', 25 * MIN), thread('priya', 'priya', 25 * MIN)),
  }),
  pr('acme/storefront#1291', 3 * HOUR, 'Cache product images at the edge', {
    mergeable: 'CONFLICTING',
    commits: commit(5 * HOUR),
  }),
  pr('acme/storefront#1294', 5 * HOUR, 'Export order history as CSV', {
    commits: commit(1 * DAY),
    comments: comments(['sam', ago(5 * HOUR)]),
  }),
  pr('acme/storefront#1279', 6 * HOUR, 'Upgrade to React 19', {
    reviewDecision: 'APPROVED',
    latestOpinionatedReviews: reviews(['dana', 'APPROVED', 6 * HOUR]),
    latestReviews: reviews(['dana', 'APPROVED', 6 * HOUR]),
  }),
  pr('acme/storefront#1296', 8 * HOUR, 'Show delivery estimates at checkout', {
    reviewRequests: requested('alex'),
    commits: commit(8 * HOUR, 'PENDING'),
  }),
  pr('acme/storefront#1301', 2 * DAY, 'Prototype saved carts', { isDraft: true }),
  pr('acme/design-system#412', 4 * HOUR, 'Add a compact density to tables', {
    reviewRequests: requested('priya'),
  }),
]

const REQUESTED = [
  pr('acme/storefront#1302', 40 * MIN, 'Format prices in the shopper’s currency', {
    ...by('dana'),
    commits: commit(2 * HOUR),
  }),
  pr('acme/storefront#1288', 1 * HOUR, 'Lazy-load product reviews', {
    ...by('sam'),
    viewerLatestReview: { state: 'COMMENTED', submittedAt: ago(2 * DAY) },
    commits: commit(1 * HOUR),
  }),
  pr('acme/design-system#409', 1 * DAY, 'Darken the focus ring for contrast', {
    ...by('alex'),
    commits: commit(1 * DAY),
  }),
]

const REVIEWED = [
  pr('acme/storefront#1270', 3 * HOUR, 'Retry failed webhooks with backoff', {
    ...by('alex'),
    commits: commit(1 * DAY),
    latestOpinionatedReviews: reviewed('me', 'APPROVED'),
    viewerLatestReview: { state: 'APPROVED', submittedAt: ago(1 * DAY) },
    reviewThreads: threads(thread('me', 'alex', 3 * HOUR)),
  }),
  pr('acme/storefront#1265', 2 * DAY, 'Split the search index by region', {
    ...by('priya'),
    commits: commit(3 * DAY),
    latestOpinionatedReviews: reviewed('me', 'CHANGES_REQUESTED'),
    viewerLatestReview: { state: 'CHANGES_REQUESTED', submittedAt: ago(2 * DAY) },
  }),
]

let input = ''
for await (const chunk of process.stdin) input += chunk
const { q, ids } = JSON.parse(input).variables
const ALL = [...MINE, ...REQUESTED, ...REVIEWED]
if (ids)
  console.log(JSON.stringify({ data: { nodes: ids.map((id) => ALL.find((n) => n.id === id)) } }))
else if (q.includes(' author:@me')) console.log(searchOnly(answer(MINE)))
else console.log(searchOnly(answer(q.includes('reviewed-by:@me') ? REVIEWED : REQUESTED)))
