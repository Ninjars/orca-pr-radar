// The worker decides each row's state and reason; the panel decides only order, filters and
// what is new.

import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  IconButton,
  Link,
  List,
  ListItem,
  type PanelContext,
  plugin,
  RelativeTime,
  Row,
  read,
  Spinner,
  Stack,
  set,
  shell,
  Text,
  Toolbar,
  update,
} from 'orca'
import {
  FOCUS_TIMEOUT_MS,
  type MineState,
  PANEL_REQUEST_MAX_MS,
  type PrRow,
  type PrsState,
  type ReviewState,
} from './protocol.ts'

const ANY_AGE = 'any'
const AGE_CHOICES = [7, 14, 30]

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_AGE_MS = 2 * 60 * 1000
// Before the one retry of a request cut off by a worker restart
const RETRY_MS = 300
// The result still arrives as prs.changed after this
const REFRESH_TIMEOUT_MS = 120 * 1000

const prs = atom<PrsState | null>(null)
const failure = atom<string | null>(null)
// Cleared by the next successful open
const openFailure = atom<string | null>(null)
// Rows whose workspace is being made
const creating = atom<string[]>([])
// The update problem last dismissed; a different one shows again
const dismissedProblem = atom<string | null>(null)

const hideDrafts = atom('hideDrafts', false, { persist: 'plugin' })
// A number of days as a string, or ANY_AGE
const hideOlderThan = atom('hideOlderThan', ANY_AGE, { persist: 'plugin' })
const collapsed = atom<string[]>('collapsedRepos', [], { persist: 'plugin' })
// When each pull request was last opened from here, by id
const seen = atom<Record<string, number>>('seen', {}, { persist: 'plugin' })
// First run; activity before it is not new
const since = atom('since', 0, { persist: 'plugin' })

type Tone = 'neutral' | 'success' | 'warning' | 'danger'

interface Look {
  label: string
  tone: Tone
  // Waiting on someone else
  hollow: boolean
  // Order within a repository
  rank: number
}

const MINE_LOOK: Record<MineState, Look> = {
  fix: { label: 'Fix', tone: 'danger', hollow: false, rank: 0 },
  reply: { label: 'Reply', tone: 'warning', hollow: false, rank: 1 },
  merge: { label: 'Merge', tone: 'success', hollow: false, rank: 2 },
  todo: { label: 'Todo', tone: 'neutral', hollow: false, rank: 3 },
  waiting: { label: 'Waiting', tone: 'neutral', hollow: true, rank: 4 },
}

const REVIEW_LOOK: Record<ReviewState, Look> = {
  review: { label: 'Review', tone: 'warning', hollow: false, rank: 1 },
  waiting: { label: 'Reviewed', tone: 'neutral', hollow: true, rank: 4 },
}

interface Item {
  row: PrRow
  look: Look
}

interface Section {
  repo: string
  items: Item[]
  attention: number
}

/** The repositories that need you most first, then the most recently active. */
function sectionsOf(items: Item[]): Section[] {
  const byRepo = new Map<string, Item[]>()
  for (const item of items) byRepo.set(item.row.repo, [...(byRepo.get(item.row.repo) ?? []), item])
  const newest = (list: Item[]) => Math.max(...list.map((item) => item.row.updatedAt))
  return [...byRepo]
    .map(([repo, list]) => ({
      repo,
      items: list.sort(
        (a, b) =>
          Number(b.row.attention) - Number(a.row.attention) ||
          a.look.rank - b.look.rank ||
          b.row.updatedAt - a.row.updatedAt,
      ),
      attention: list.filter((item) => item.row.attention).length,
    }))
    .sort((a, b) => b.attention - a.attention || newest(b.items) - newest(a.items))
}

function isNew(row: PrRow, marks: Record<string, number>, start: number): boolean {
  return row.activityAt !== null && row.activityAt > (marks[row.id] ?? start)
}

/** Also forgets pull requests no longer listed. */
function markSeen(ids: string[], listed: PrRow[]): void {
  const now = Date.now()
  update(seen, (marks) => {
    const next: Record<string, number> = {}
    for (const row of listed)
      if (marks[row.id] !== undefined) next[row.id] = marks[row.id] as number
    for (const id of ids) next[id] = now
    return next
  })
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

function receive(next: PrsState): void {
  const current = read(prs)
  // A restarted worker starts empty; keep showing the old rows until it has fetched
  const restarted = next.status === 'starting' && current !== null && current.fetchedAt !== null
  set(prs, restarted ? { ...current, fetching: next.fetching } : next)
  set(failure, null)
  if (next.status === 'ready') markSeen([], [...next.mine, ...next.reviews])
}

/** The worker restarted before answering. */
function disconnected(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'unavailable'
}

let requests = 0

async function refresh(maxAgeMs: number, retry = true): Promise<void> {
  const mine = ++requests
  const startedAt = Date.now()
  try {
    const next = await plugin.request(
      'prs.refresh',
      { maxAgeMs },
      { timeoutMs: REFRESH_TIMEOUT_MS },
    )
    receive(next)
  } catch (error) {
    const current = read(prs)
    // Stale failure: a later request superseded it, or a fetch landed after we gave up waiting
    if (mine !== requests) return
    if (current !== null && (current.fetchedAt ?? 0) >= startedAt) return
    if (retry && disconnected(error)) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
      if (mine === requests) await refresh(maxAgeMs, false)
      return
    }
    // A worker that died mid-fetch must not leave the refresh button stuck as a spinner
    if (current !== null) set(prs, { ...current, fetching: false })
    set(failure, messageOf(error))
  }
}

async function openWorkspace(workspaceId: string): Promise<void> {
  try {
    await plugin.request('prs.openWorkspace', { workspaceId })
    set(openFailure, null)
  } catch (error) {
    set(openFailure, `The workspace: ${messageOf(error)}`)
  }
}

async function createWorkspace(row: PrRow): Promise<void> {
  update(creating, (ids) => [...ids, row.id])
  try {
    // The row gets its workspace button when Orca reports the new workspace
    await plugin.request('prs.createWorkspace', { id: row.id }, { timeoutMs: PANEL_REQUEST_MAX_MS })
    set(openFailure, null)
  } catch (error) {
    set(openFailure, `The new workspace: ${messageOf(error)}`)
  } finally {
    update(creating, (ids) => ids.filter((id) => id !== row.id))
  }
}

async function openInBrowser(row: PrRow): Promise<void> {
  const state = read(prs)
  markSeen([row.id], state === null ? [] : [...state.mine, ...state.reviews])
  try {
    // An older worker without prs.focus also lands on a new tab
    const focused = await plugin
      .request('prs.focus', { url: row.url }, { timeoutMs: FOCUS_TIMEOUT_MS + 5_000 })
      .catch(() => false)
    if (!focused) await shell.openExternal(row.url)
    set(openFailure, null)
  } catch (error) {
    set(openFailure, `The browser: ${messageOf(error)}`)
  }
}

export function setup(ctx: PanelContext): void {
  if (read(since) === 0) set(since, Date.now())
  ctx.subscriptions.push(plugin.on('prs.changed', receive))
  // Show what the worker already has before the refresh answers
  plugin
    .request('prs.get')
    .then((next) => {
      if (read(prs) === null) set(prs, next)
    })
    // The refresh below fails the same way and reports it
    .catch(() => undefined)
  // The worker polls in the background; this only catches up a worker that was asleep
  void refresh(MAX_AGE_MS)
}

function toggleRepo(repo: string, open: boolean): void {
  update(collapsed, (shut) =>
    open ? shut.filter((r) => r !== repo) : [...new Set([...shut, repo])],
  )
}

function ItemBody({ item, fresh }: { item: Item; fresh: boolean }) {
  const { row, look } = item
  const { tone } = look
  return (
    <Row gap="xs" align="start">
      {/* Unshrinkable, or a long title overlaps the dot */}
      <Box shrink={false}>
        <Text tone={tone} muted={tone === 'neutral'} size="xs">
          {look.hollow ? '○' : '●'}
        </Text>
      </Box>
      <Box grow shrink minWidth={0} direction="column" gap="none">
        <Box direction="row" gap="xs" minWidth={0}>
          <Box shrink={false}>
            <Text size="xs" weight="semibold" tone={tone} muted={tone === 'neutral'}>
              {look.label}
            </Text>
          </Box>
          <Box shrink minWidth={0}>
            <Text truncate size="xs" muted={look.hollow}>
              {`#${row.number} ${row.title}`}
            </Text>
          </Box>
        </Box>
        <Text truncate size="xs" tone={tone} muted={tone === 'neutral'}>
          {row.note}
        </Text>
      </Box>
      <Box shrink={false} direction="row" gap="xs" align="center">
        {fresh ? <Badge tone="accent">New</Badge> : null}
        <Text muted size="xs">
          {/* muted on the outer Text does not reach RelativeTime */}
          <RelativeTime at={row.updatedAt} format="duration" muted />
        </Text>
      </Box>
    </Row>
  )
}

/** Opens the row's workspace, or makes one when its repository has a local project. */
function WorkspaceAction({ row }: { row: PrRow }) {
  const { workspaceId } = row
  if (workspaceId !== null) {
    return (
      <IconButton
        icon="branch"
        label="Open its workspace"
        variant="ghost"
        size="xs"
        onPress={() => openWorkspace(workspaceId)}
      />
    )
  }
  if (row.projectId === null || row.branch === null) return null
  if (read(creating).includes(row.id)) return <Spinner label="Making its workspace" labelHidden />
  return (
    <IconButton
      icon="add"
      label="Make a workspace for it"
      variant="ghost"
      size="xs"
      onPress={() => createWorkspace(row)}
    />
  )
}

function RepoSection({ section }: { section: Section }) {
  const marks = read(seen)
  const start = read(since)
  const count = section.items.length
  const parts = [
    section.attention > 0
      ? `${section.attention} need${section.attention === 1 ? 's' : ''} you`
      : null,
    `${count} open`,
  ]
  return (
    <Collapsible
      title={section.repo}
      description={parts.filter((part) => part !== null).join(' · ')}
      open={!read(collapsed).includes(section.repo)}
      onChange={(open) => toggleRepo(section.repo, open)}
    >
      <Stack gap="none">
        {section.items.map((item) => (
          // A pressable ListItem cannot hold a button and a List holds only ListItems, so each
          // row is its own List with the workspace button beside it
          <Row key={item.row.id} gap="none" align="center">
            <Box grow shrink minWidth={0}>
              <List label={section.repo}>
                {/* Its key is what tests find the row by */}
                <ListItem key={item.row.id} onPress={() => openInBrowser(item.row)}>
                  <ItemBody item={item} fresh={isNew(item.row, marks, start)} />
                </ListItem>
              </List>
            </Box>
            <WorkspaceAction row={item.row} />
          </Row>
        ))}
      </Stack>
    </Collapsible>
  )
}

interface Filters {
  drafts: boolean
  // Hide rows not updated for this many days; null hides none
  maxDays: number | null
}

function hiddenByFilters(row: PrRow, filters: Filters, now: number): boolean {
  if (row.attention) return false
  if (filters.drafts && row.draft) return true
  return filters.maxDays !== null && now - row.updatedAt >= filters.maxDays * DAY_MS
}

function MineFilters({ filters, hidden }: { filters: Filters; hidden: number }) {
  return (
    <Stack gap="xs">
      {/* Buttons, because only Text and Button take a size; Select and Checkbox stay large.
          Active is solid accent: untoned solid is a faint grey in light themes */}
      <Row gap="sm" align="center" wrap>
        <Button
          size="xs"
          variant={filters.drafts ? 'solid' : 'outline'}
          tone={filters.drafts ? 'accent' : 'neutral'}
          icon={filters.drafts ? 'check' : undefined}
          onPress={() => set(hideDrafts, !filters.drafts)}
        >
          Hide drafts
        </Button>
        <Row gap="xs" align="center" wrap>
          {/* Unshrinkable, or it wraps onto two lines when narrow */}
          <Box shrink={false}>
            <Text size="xs" muted>
              Hide older than
            </Text>
          </Box>
          {/* Pressing the selected one again turns the age filter off */}
          <Toolbar label="Hide older than" gap="none">
            {AGE_CHOICES.map((days) => (
              <Button
                key={days}
                size="xs"
                variant={filters.maxDays === days ? 'solid' : 'ghost'}
                tone={filters.maxDays === days ? 'accent' : 'neutral'}
                onPress={() =>
                  set(hideOlderThan, filters.maxDays === days ? ANY_AGE : String(days))
                }
              >
                {`${days}d`}
              </Button>
            ))}
          </Toolbar>
        </Row>
      </Row>
      {hidden > 0 ? (
        <Text size="xs" muted>
          {`${hidden} hidden by filters`}
        </Text>
      ) : null}
    </Stack>
  )
}

function Omitted({ count }: { count: number }) {
  if (count === 0) return null
  return (
    <Text size="xs" muted>
      {`Only the most recent were checked. ${count} more on GitHub`}
    </Text>
  )
}

function Header({ state }: { state: PrsState }) {
  return (
    <Row justify="between" align="center" gap="xs">
      <Text size="xs" muted>
        {state.fetchedAt === null ? 'Not updated yet' : 'Updated '}
        {/* The default format follows Orca's language, mixing with this English; duration does not */}
        {state.fetchedAt === null ? null : (
          <RelativeTime at={state.fetchedAt} format="duration" muted />
        )}
        {state.fetchedAt === null ? null : ' ago'}
      </Text>
      {state.fetching ? (
        <Spinner label="Updating" labelHidden />
      ) : (
        <IconButton
          icon="refresh"
          label="Refresh"
          variant="ghost"
          size="xs"
          onPress={() => refresh(0)}
        />
      )}
    </Row>
  )
}

function Problem({
  title,
  text,
  onDismiss,
}: {
  title: string
  text: string
  onDismiss: () => void
}) {
  return (
    <Callout tone="danger" title={title} icon="error">
      <Row justify="between" align="start" gap="xs">
        <Box shrink minWidth={0}>
          <Text size="xs">{text}</Text>
        </Box>
        <IconButton icon="close" label="Dismiss" variant="ghost" size="xs" onPress={onDismiss} />
      </Row>
    </Callout>
  )
}

export default function PrsPanel() {
  const state = read(prs)
  const failed = read(failure)
  const notOpened = read(openFailure)
  const age = Number(read(hideOlderThan))
  const filters: Filters = {
    drafts: read(hideDrafts),
    // A stored value no button offers any more could never be turned off
    maxDays: AGE_CHOICES.includes(age) ? age : null,
  }

  if (state === null) {
    return failed === null ? (
      <Spinner label="Loading pull requests" />
    ) : (
      <Callout tone="danger" title="Could not load" icon="error">
        <Text size="xs">{failed}</Text>
      </Callout>
    )
  }

  const now = Date.now()
  const kept = state.mine.filter((row) => !hiddenByFilters(row, filters, now))
  const items: Item[] = [
    ...kept.map((row) => ({ row, look: MINE_LOOK[row.state] })),
    ...state.reviews.map((row) => ({ row, look: REVIEW_LOOK[row.state] })),
  ]
  const sections = sectionsOf(items)
  const needYou = items.filter((item) => item.row.attention).length
  const marks = read(seen)
  const unseen = items
    .filter((item) => isNew(item.row, marks, read(since)))
    .map((item) => item.row.id)
  const problem = state.problem ?? failed

  return (
    <Stack gap="sm">
      <Header state={state} />
      {problem === null || problem === read(dismissedProblem) ? null : (
        <Problem
          title="Could not update"
          text={problem}
          onDismiss={() => set(dismissedProblem, problem)}
        />
      )}
      {notOpened === null ? null : (
        <Problem title="Could not open" text={notOpened} onDismiss={() => set(openFailure, null)} />
      )}
      {state.warning === null ? null : (
        <Text size="xs" tone="warning">
          {state.warning}
        </Text>
      )}
      {/* Before the first fetch, an empty list would read as "none" */}
      {state.fetchedAt === null ? (
        problem === null ? (
          <Spinner label="Loading pull requests" />
        ) : null
      ) : (
        <Stack gap="sm">
          <Row justify="between" align="center" gap="xs">
            <Text size="xs" weight="semibold" tone={needYou > 0 ? 'warning' : undefined}>
              {needYou > 0 ? `${needYou} need${needYou === 1 ? 's' : ''} you` : 'Nothing needs you'}
            </Text>
            {unseen.length > 0 ? (
              <Text size="xs">
                <Link onPress={() => markSeen(unseen, [...state.mine, ...state.reviews])}>
                  {`Mark ${unseen.length} seen`}
                </Link>
              </Text>
            ) : null}
          </Row>
          <MineFilters filters={filters} hidden={state.mine.length - kept.length} />
          {sections.length === 0 ? (
            <EmptyState title="No open pull requests" icon="check" />
          ) : (
            sections.map((section) => <RepoSection key={section.repo} section={section} />)
          )}
          <Omitted count={state.omitted} />
        </Stack>
      )}
    </Stack>
  )
}
