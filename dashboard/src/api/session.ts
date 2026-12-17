/** Isolate private results by sign-in. A delayed 401 from a previous session
 * must not tear down the next one. No cookie or credential is stored here. */
const listeners = new Set<() => void>()
let state = { generation: 0, expired: false }
export const currentSession = () => state
export function observeSession(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
function advance(expired: boolean) {
  state = { generation: state.generation + 1, expired }
  for (const notify of listeners) notify()
}
export function signedIn() {
  advance(false)
}
export function signedOut(session: typeof state) {
  if (session === state && !state.expired) advance(true)
}
export function checkSession(session: typeof state, path: string, status: number) {
  if (
    status !== 401 ||
    ['/auth/status', '/auth/login', '/auth/setup', '/auth/password'].includes(path.split('?')[0])
  )
    return
  signedOut(session)
}
