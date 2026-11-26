// GitHub answer shapes for tests and fixtures. All data is made up.

export type Node = Record<string, unknown>

export function prNode(place: string, overrides: Node = {}): Node {
  const [path = '', number = '1'] = place.split('#')
  const [owner = '', name = ''] = path.split('/')
  return {
    id: `PR_${place}`,
    number: Number(number),
    url: `https://github.com/${path}/pull/${number}`,
    headRefName: `${name}-${number}`,
    title: `${name} ${number} title`,
    isDraft: false,
    updatedAt: new Date().toISOString(),
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    author: { login: 'me' },
    repository: { name, owner: { login: owner } },
    reviewRequests: { totalCount: 0, nodes: [] },
    latestOpinionatedReviews: { totalCount: 0, nodes: [] },
    latestReviews: { totalCount: 0, nodes: [] },
    reviewThreads: { totalCount: 0, nodes: [] },
    comments: { nodes: [] },
    viewerLatestReview: null,
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    ...overrides,
  }
}

export interface AnswerOptions {
  total?: number
  next?: string | null
  errors?: { message: string; path?: (string | number)[] }[]
}

export function answer(nodes: unknown[], options: AnswerOptions = {}): string {
  return JSON.stringify({
    data: {
      viewer: { login: 'me' },
      search: {
        issueCount: options.total ?? nodes.length,
        pageInfo: { hasNextPage: options.next != null, endCursor: options.next ?? null },
        nodes,
      },
    },
    ...(options.errors ? { errors: options.errors } : {}),
  })
}

export const requested = (...logins: string[]) => ({
  totalCount: logins.length,
  nodes: logins.map((login) => ({ requestedReviewer: { __typename: 'User', login } })),
})

export const reviewed = (login: string, state: string, __typename = 'User') => ({
  totalCount: 1,
  nodes: [{ state, author: { __typename, login } }],
})

/** Review threads: [who started it, who spoke last, resolved?]. */
export const threads = (...list: [string, string, boolean?][]) => ({
  totalCount: list.length,
  nodes: list.map(([starter, last, resolved = false]) => ({
    isResolved: resolved,
    first: { nodes: [{ author: { login: starter } }] },
    last: {
      nodes: [{ createdAt: new Date().toISOString(), author: { __typename: 'User', login: last } }],
    },
  })),
})

/** Conversation comments: [who, when (ISO)]. */
export const comments = (...list: [string, string][]) => ({
  nodes: list.map(([login, createdAt]) => ({ createdAt, author: { __typename: 'User', login } })),
})

export const checks = (state: string | null) => ({
  nodes: [{ commit: { statusCheckRollup: state === null ? null : { state } } }],
})

type Variables = Record<string, string | string[] | null>

/** The search leaves threads and comments to the details query; drop them as it would. */
export function searchOnly(text: string): string {
  try {
    const body = JSON.parse(text)
    for (const node of body?.data?.search?.nodes ?? []) {
      if (node && typeof node === 'object') {
        delete node.reviewThreads
        delete node.comments
      }
    }
    return JSON.stringify(body)
  } catch {
    return text
  }
}

/**
 * Wraps a fake search so it also answers the details query, from the nodes its searches returned,
 * as GitHub would. Searches pass through to `search`.
 */
export function withDetails(search: (variables: Variables) => string | Promise<string>) {
  const served = new Map<string, Node>()
  return async (variables: Variables): Promise<string> => {
    const { ids } = variables
    if (Array.isArray(ids)) {
      return JSON.stringify({ data: { nodes: ids.map((id) => served.get(id) ?? null) } })
    }
    const text = await search(variables)
    try {
      for (const node of JSON.parse(text)?.data?.search?.nodes ?? []) {
        if (typeof node?.id === 'string') served.set(node.id, node)
      }
    } catch {
      // Not JSON: the caller is testing a broken answer
    }
    return searchOnly(text)
  }
}
