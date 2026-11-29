/**
 * Authentication and user administration.
 *
 * Route permissions are decided centrally in `permissionFor`, and mutations default to `trade`.
 * A route added later is therefore closed to backtest-only users until someone deliberately
 * opens it, which is the direction a mistake should fail in.
 */
import http from 'node:http';
import {
  AuthStore,
  ROLE_LABELS,
  ROLES,
  SESSION_TTL_MS,
  SHARE_MAX_HOURS,
  can,
  isRole,
  passwordProblem,
  type Permission,
  type Role,
  type User,
} from './store.ts';
import { logger } from '../log.ts';

const log = logger.scoped('auth');
export const SESSION_COOKIE = 'vnedge_session';

/** Mutating routes a backtest-only user may still call: they compute, they do not trade. */
const BACKTEST_SAFE: RegExp[] = [
  /^\/api\/backtest\/run$/,
  /^\/api\/validation\/run$/,
  /^\/api\/validation\/history\/fetch$/,
  /^\/api\/dev\/script-list$/,
  /^\/api\/library\/favorites$/, // decision 153: a favorite is the viewer's own bookmark, not a trade
];

/** What a request needs. `null` means the route is public. */
export function permissionFor(method: string, pathname: string): Permission | null {
  if (pathname === '/api/auth/login' || pathname === '/api/auth/setup' || pathname === '/api/auth/status')
    return null;
  if (pathname.startsWith('/api/auth/')) return 'read'; // me, logout, own password: any signed-in user
  if (pathname.startsWith('/api/users')) return 'admin';
  if (pathname.startsWith('/api/share')) return 'admin'; // decision 117: share links are an administrator's to mint and revoke
  if (pathname.startsWith('/api/connections/')) return 'admin';
  if (method === 'GET' || method === 'HEAD') return 'read';
  if (BACKTEST_SAFE.some((r) => r.test(pathname))) return 'backtest';
  return 'trade'; // default-deny for anything that changes state
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    // a malformed percent-encoding is a bad cookie, not a reason to take the process down (audit of 8 Oct, P1)
    if (k) {
      const raw = part.slice(i + 1).trim();
      try {
        out[k] = decodeURIComponent(raw);
      } catch {
        out[k] = raw;
      }
    }
  }
  return out;
}

export function cookieHeader(token: string, maxAgeSec: number, secure: boolean): string {
  const bits = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

/** True when the request reached us over TLS, directly or through a proxy that says so. */
export function isSecureRequest(req: http.IncomingMessage): boolean {
  if ((req.socket as any)?.encrypted) return true;
  return (
    String(req.headers['x-forwarded-proto'] ?? '')
      .split(',')[0]
      .trim() === 'https'
  );
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost']);
const isLoopbackAddress = (a: string) => LOOPBACK.has(a.trim().replace(/^\[|\]$/g, ''));

/**
 * The address the request really came from.
 *
 * Behind a reverse proxy every request arrives from loopback, which would make a public caller
 * look local. When the immediate peer is loopback we therefore believe `X-Forwarded-For`, whose
 * leftmost entry is the original client. A direct connection has no proxy to trust, so the
 * header is ignored and the socket wins.
 */
export function clientAddress(req: http.IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? '';
  if (!isLoopbackAddress(peer)) return peer;
  // Behind the proxy on this box the header's RIGHTMOST entry is the one the proxy itself appended;
  // anything to its left came from the client and can say "127.0.0.1". nginx here sets the header to
  // $remote_addr outright, but the code must not depend on that (review, 16 Oct).
  const parts = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.at(-1) || peer;
}

/** Loopback-only, used to gate first-run setup so nobody can claim an empty instance remotely. */
export function isLoopback(req: http.IncomingMessage): boolean {
  return isLoopbackAddress(clientAddress(req));
}

export const publicUser = (u: User) => ({ ...u, roleLabel: ROLE_LABELS[u.role] });

/** Simple per-username and per-address throttle so the login form cannot be ground down. */
class LoginThrottle {
  private hits = new Map<string, { n: number; until: number }>();
  private readonly max = 8;
  private readonly windowMs = 10 * 60_000;
  check(key: string, now = Date.now()): number {
    const h = this.hits.get(key);
    if (!h || h.until <= now) return 0;
    return h.n >= this.max ? Math.ceil((h.until - now) / 1000) : 0;
  }
  fail(key: string, now = Date.now()): void {
    const h = this.hits.get(key);
    if (!h || h.until <= now) this.hits.set(key, { n: 1, until: now + this.windowMs });
    else h.n++;
  }
  clear(key: string): void {
    this.hits.delete(key);
  }
}

export interface AuthContext {
  store: AuthStore;
  throttle: LoginThrottle;
}

export function createAuth(store: AuthStore): AuthContext {
  return { store, throttle: new LoginThrottle() };
}

type Add = (
  method: string,
  route: string,
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    params: Record<string, string>,
    url: URL,
    body: any,
  ) => unknown,
) => void;

export function authRoutes(
  add: Add,
  ctx: AuthContext,
  currentUser: (req: http.IncomingMessage) => User | null,
) {
  const { store, throttle } = ctx;
  const fail = (status: number, message: string) => {
    const e: any = new Error(message);
    e.status = status;
    throw e;
  };
  /** Store validation failures are the caller's fault, not ours: surface them as 400, not 500. */
  const valid = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e: any) {
      fail(400, String(e?.message ?? e));
      throw e;
    }
  };

  // ---- share links (decision 117): a read-only, expiring, revocable way in for someone without an account ----
  add('GET', '/api/share', () => ({ links: store.listShareLinks(), maxHours: SHARE_MAX_HOURS }));
  add('POST', '/api/share', (req, _res, _p, _u, body) => {
    const me = currentUser(req);
    const { link, token } = valid(() =>
      store.createShareLink({
        label: body?.label,
        hours: Number(body?.hours ?? 48),
        createdBy: me?.id ?? null,
      }),
    );
    const proto = isSecureRequest(req) ? 'https' : 'http';
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost')
      .split(',')[0]
      .trim();
    log.warn(
      `share link #${link.id} "${link.label}" created by ${me?.username ?? 'unknown'}, expires ${new Date(link.expiresAt).toISOString()}`,
    );
    return { link, url: `${proto}://${host}/share/${token}` };
  });
  add('DELETE', '/api/share/:id', (req, _res, p) => {
    const link = valid(() => store.revokeShareLink(Number(p.id)));
    log.warn(`share link #${link.id} revoked by ${currentUser(req)?.username ?? 'unknown'}`);
    return { link };
  });

  add('GET', '/api/auth/status', (req) => ({
    configured: store.countUsers() > 0,
    canSetup: store.countUsers() === 0 && isLoopback(req),
    roles: ROLES.map((r) => ({ role: r, label: ROLE_LABELS[r] })),
  }));

  // First run only, and only from the machine itself.
  add('POST', '/api/auth/setup', (req, res, _p, _u, body) => {
    if (store.countUsers() > 0) fail(409, 'already configured');
    if (!isLoopback(req)) fail(403, 'the first administrator must be created from the server itself');
    const user = valid(() =>
      store.createUser({
        username: String(body?.username ?? ''),
        password: String(body?.password ?? ''),
        role: 'admin',
        displayName: body?.displayName,
      }),
    );
    const s = store.startSession(user.id);
    res.setHeader(
      'Set-Cookie',
      cookieHeader(s.token, Math.floor(SESSION_TTL_MS / 1000), isSecureRequest(req)),
    );
    log.warn(`first administrator created: ${user.username}`);
    return { user: publicUser(user) };
  });

  add('POST', '/api/auth/login', (req, res, _p, _u, body) => {
    const username = String(body?.username ?? '').trim();
    const addr = clientAddress(req) || 'unknown';
    for (const key of [`u:${username.toLowerCase()}`, `a:${addr}`]) {
      const wait = throttle.check(key);
      if (wait) fail(429, `too many attempts, try again in ${wait}s`);
    }
    const user = store.login(username, String(body?.password ?? ''));
    if (!user) {
      throttle.fail(`u:${username.toLowerCase()}`);
      throttle.fail(`a:${addr}`);
      log.warn(`failed login for ${username || '(blank)'} from ${addr}`);
      fail(401, 'wrong username or password');
    }
    throttle.clear(`u:${username.toLowerCase()}`);
    throttle.clear(`a:${addr}`);
    const s = store.startSession(user!.id);
    res.setHeader(
      'Set-Cookie',
      cookieHeader(s.token, Math.floor(SESSION_TTL_MS / 1000), isSecureRequest(req)),
    );
    log.info(`${user!.username} signed in as ${user!.role}`);
    return { user: publicUser(user!) };
  });

  add('POST', '/api/auth/logout', (req, res) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) store.revoke(token);
    res.setHeader('Set-Cookie', cookieHeader('', 0, isSecureRequest(req)));
    return { ok: true };
  });

  add('GET', '/api/auth/me', (req) => {
    const u = currentUser(req);
    if (!u) fail(401, 'not signed in');
    return {
      user: publicUser(u!),
      permissions: (['read', 'backtest', 'trade', 'admin'] as Permission[]).filter((p) => can(u!.role, p)),
      sessions: store.sessionCount(u!.id),
    };
  });

  /** Change your own password. Requires the current one, and signs every other session out. */
  add('POST', '/api/auth/password', (req, res, _p, _u, body) => {
    const u = currentUser(req);
    if (!u) fail(401, 'not signed in');
    if (!store.login(u!.username, String(body?.current ?? ''))) fail(403, 'current password is wrong');
    const next = String(body?.next ?? '');
    const problem = passwordProblem(next);
    if (problem) fail(400, problem);
    if (String(body?.current ?? '') === next) fail(400, 'the new password must differ from the current one');
    valid(() => store.updateUser(u!.id, { password: next }));
    const s = store.startSession(u!.id); // keep this browser signed in
    res.setHeader(
      'Set-Cookie',
      cookieHeader(s.token, Math.floor(SESSION_TTL_MS / 1000), isSecureRequest(req)),
    );
    log.info(`${u!.username} changed their password`);
    return { ok: true };
  });

  add('POST', '/api/auth/profile', (req, _res, _p, _u, body) => {
    const u = currentUser(req);
    if (!u) fail(401, 'not signed in');
    return {
      user: publicUser(
        valid(() => store.updateUser(u!.id, { displayName: String(body?.displayName ?? u!.displayName) })),
      ),
    };
  });

  // ---- administration ----

  add('GET', '/api/users', () => ({
    users: store.listUsers().map(publicUser),
    roles: ROLES.map((r) => ({ role: r, label: ROLE_LABELS[r] })),
  }));

  add('POST', '/api/users', (_req, _res, _p, _u, body) => {
    const role = body?.role;
    if (!isRole(role)) fail(400, `role must be one of ${ROLES.join(', ')}`);
    const user = valid(() =>
      store.createUser({
        username: String(body?.username ?? ''),
        password: String(body?.password ?? ''),
        role,
        displayName: body?.displayName,
      }),
    );
    log.info(`user ${user.username} created as ${user.role}`);
    return { user: publicUser(user) };
  });

  add('POST', '/api/users/:id', (req, _res, params, _u, body) => {
    const id = Number(params.id);
    const me = currentUser(req);
    const patch: any = {};
    if (body?.role !== undefined) patch.role = body.role;
    if (body?.displayName !== undefined) patch.displayName = body.displayName;
    if (body?.disabled !== undefined) patch.disabled = Boolean(body.disabled);
    if (body?.password !== undefined) patch.password = String(body.password);
    if (me && me.id === id && patch.role && patch.role !== me.role)
      fail(400, 'change your own role from another administrator account');
    const user = valid(() => store.updateUser(id, patch));
    log.info(
      `user ${user.username} updated${patch.role ? ` to ${patch.role}` : ''}${patch.disabled !== undefined ? (patch.disabled ? ' (disabled)' : ' (enabled)') : ''}`,
    );
    return { user: publicUser(user) };
  });

  add('DELETE', '/api/users/:id', (req, _res, params) => {
    const id = Number(params.id);
    const me = currentUser(req);
    if (me && me.id === id) fail(400, 'you cannot delete your own account');
    const target = store.getUser(id);
    valid(() => store.deleteUser(id));
    log.info(`user ${target?.username ?? id} deleted`);
    return { ok: true };
  });

  add('POST', '/api/users/:id/sessions/revoke', (_req, _res, params) => {
    const id = Number(params.id);
    store.revokeAllFor(id);
    return { ok: true };
  });
}
