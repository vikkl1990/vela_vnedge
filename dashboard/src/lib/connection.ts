/** A lazy page chunk that no longer exists on the server: the tab predates the current deploy. */
export const isChunkLoadError = (message: string | undefined) =>
  /dynamically imported module|Importing a module script failed|error loading dynamically imported|Unable to preload CSS/i.test(
    message ?? '',
  )

const RELOAD_KEY = 'vnedge.chunk-reload'
type Store = Pick<Storage, 'getItem' | 'setItem'>

/**
 * Whether to reload for a missing chunk now. At most once a minute: if the reload does not fix it,
 * the page shows its error instead of reloading in a loop.
 */
export function shouldReloadForChunk(store: Store, now: number): boolean {
  const last = Number(store.getItem(RELOAD_KEY))
  if (Number.isFinite(last) && last > 0 && now - last < 60_000) return false
  store.setItem(RELOAD_KEY, String(now))
  return true
}

export type FeedState = 'checking' | 'connected' | 'disconnected' | 'unknown'
type HealthQuery = {
  isSuccess: boolean
  isError: boolean
  data?: { feed?: { connected?: boolean } }
}
/**
 * The market feed as far as this page knows. "Disconnected" is said only when the engine reports
 * it; a health check that is still loading or has failed is not a disconnect.
 */
export function feedState(health: HealthQuery): FeedState {
  // A failed refresh keeps the last answer in `data`, but it no longer describes now.
  if (health.isError) return 'unknown'
  if (!health.isSuccess || !health.data?.feed) return 'checking'
  return health.data.feed.connected ? 'connected' : 'disconnected'
}
export const FEED_LABEL: Record<FeedState, string> = {
  checking: 'Checking feed',
  connected: 'Feed connected',
  disconnected: 'Feed disconnected',
  unknown: 'Feed status unknown',
}

/** What the dashboard's own event stream means for how fresh the page is; null while it is live. */
export function streamNote(status: 'connecting' | 'connected' | 'reconnecting' | 'offline'): string | null {
  if (status === 'connected' || status === 'connecting') return null
  return status === 'offline' ? 'Live updates off · refreshing every 10 s' : 'Reconnecting live updates'
}

/** How long a request may take before it is abandoned. A write may still have been received. */
export const requestTimeoutMs = (method: string | undefined) =>
  !method || method.toUpperCase() === 'GET' ? 15_000 : 30_000
export const timeoutMessage = (method: string | undefined) =>
  !method || method.toUpperCase() === 'GET'
    ? 'No response in 15 s'
    : 'No response in 30 s; the request may still have been received'

/** Single-key shortcuts can clash with assistive software, so a page that binds them offers a switch. */
export const SHORTCUTS_KEY = 'vnedge.cockpit-shortcuts'
export const shortcutsOn = (store: Pick<Storage, 'getItem'>) => store.getItem(SHORTCUTS_KEY) !== 'off'
