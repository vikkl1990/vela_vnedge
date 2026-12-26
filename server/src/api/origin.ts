const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
/** A local development origin: the only cross-origin caller that may carry credentials. */
export const localDevOrigin = (origin: string) => LOCAL.test(origin);

/**
 * Whether a state-changing request comes from another site. Browsers send `Origin` on every
 * cross-site POST, PUT and DELETE, so a present Origin whose host is not the one the request was
 * addressed to is refused. This is a second layer under the SameSite=Strict session cookie.
 * A request with no Origin (curl, a server-side client) is not a browser cross-site request.
 */
export function crossSiteWrite(
  method: string | undefined,
  origin: string | undefined,
  host: string | undefined,
): boolean {
  if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(method ?? '')) return false;
  if (!origin) return false;
  if (localDevOrigin(origin)) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return true; // "null" and anything unparseable: an opaque or forged origin
  }
  return !host || originHost.toLowerCase() !== host.toLowerCase();
}
