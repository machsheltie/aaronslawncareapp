import { isIP } from 'node:net';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { Db } from './db.ts';
import type { Config } from './config.ts';
import { createRouter, HttpError, type Ctx, type Reply, type Router } from './http/router.ts';
import { readJson, readRaw } from './http/body.ts';
import { SESSION_COOKIE_NAME, parseCookies, sessionCookie } from './http/cookies.ts';
import { verifyNetlifySignature } from './http/netlifySignature.ts';
import { ipBucketKey } from './http/ipBucket.ts';

const BODY_LIMIT = 1_000_000;
// Longest textual IPv6 address (an IPv4-mapped one).
const MAX_IP_LENGTH = 45;

const isIpLiteral = (s: string): boolean => s.length <= MAX_IP_LENGTH && isIP(s) !== 0;

// What resolveUser returns: the user, plus renewed=true when the session's expiry was just pushed out
// (sliding sessions), so the response re-issues the session cookie with a fresh 30-day lifetime.
export type ResolvedUser = { id: string; email: string; renewed?: boolean };

// Adds the renewed session cookie to a reply's headers, unless the reply already sets the session
// cookie itself (login issues a new one, logout clears it); those win.
function withRenewedSession(headers: Reply['headers'], renewCookie: string | undefined): Reply['headers'] {
  if (!renewCookie) return headers;
  const key = Object.keys(headers ?? {}).find((k) => k.toLowerCase() === 'set-cookie');
  const existing = key === undefined ? [] : ([] as string[]).concat(headers![key]);
  if (existing.some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))) return headers;
  const rest = { ...headers };
  if (key !== undefined) delete rest[key];
  return { ...rest, 'Set-Cookie': [...existing, renewCookie] };
}

export function createApp(deps: {
  db: Db;
  config: Config;
  resolveUser(token: string | undefined): Promise<ResolvedUser | null>;
  routes: (r: Router) => void;
}): RequestListener {
  const router = createRouter();
  router.add('GET', '/api/health', async () => ({ status: 200, json: { ok: true } }));
  deps.routes(router);

  // Per-request state the error path needs too: a renewal already written to the database must reach
  // the browser even when the route then fails, or the cookie would lapse on its old date.
  type RequestState = { renewCookie?: string };

  function send(res: ServerResponse, reply: Reply, state: RequestState, close = false): void {
    const body = reply.json === undefined ? '' : JSON.stringify(reply.json);
    res.writeHead(reply.status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...(close ? { Connection: 'close' } : {}),
      ...withRenewedSession(reply.headers, state.renewCookie),
    });
    res.end(body);
  }

  function clientIp(req: IncomingMessage): string {
    // Netlify's /api/* proxy is a signed rewrite: it sends the visitor's address in
    // x-nf-client-connection-ip and an x-nf-sign JWS made with NETLIFY_PROXY_SECRET. Anyone calling
    // the API directly can send any header they like (X-Forwarded-For, X-Real-IP and the Netlify
    // one included), so the Netlify header is trusted only behind a valid, unexpired signature.
    // Every other request is keyed by the socket address: behind Railway's edge that is the edge's
    // own address, so all unsigned callers share one rate-limit bucket however they rotate headers.
    // Only an IPv4/IPv6 literal of at most 45 characters is kept (it is stored per login attempt).
    // An IPv6 address is reduced to its /64 prefix, so one connection cannot rotate addresses to
    // get a fresh bucket each time.
    const sign = req.headers['x-nf-sign'];
    if (verifyNetlifySignature(typeof sign === 'string' ? sign : undefined, deps.config.netlifyProxySecret, Date.now())) {
      const nf = req.headers['x-nf-client-connection-ip'];
      if (typeof nf === 'string' && isIpLiteral(nf.trim())) return ipBucketKey(nf.trim());
    }
    const socketIp = req.socket.remoteAddress ?? '';
    return isIpLiteral(socketIp) ? ipBucketKey(socketIp) : '';
  }

  async function handle(req: IncomingMessage, res: ServerResponse, state: RequestState): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const safe = method === 'GET' || method === 'HEAD';

    // Matched first only so a route can opt out of the Origin check; an unknown path still gets 403.
    const route = router.match(method, url.pathname);
    if (!safe && !route?.skipOrigin && req.headers.origin !== deps.config.appOrigin) {
      throw new HttpError(403, 'BAD_ORIGIN', 'Origin not allowed');
    }
    if (!route) throw new HttpError(404, 'NOT_FOUND', 'Not found');

    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    const resolved = await deps.resolveUser(token);
    // Only id and email reach the route: `renewed` is this layer's business, not the reply's.
    const user = resolved ? { id: resolved.id, email: resolved.email } : null;
    if (resolved?.renewed && token) state.renewCookie = sessionCookie(token, deps.config.cookieSecure);
    if (route.auth && !user) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in required');

    let body: unknown;
    if (!safe) body = route.rawBody === undefined ? await readJson(req, BODY_LIMIT) : await readRaw(req, route.rawBody);
    send(res, await route.handler({ req, url, ip: clientIp(req), cookies, body, user, params: route.params }), state);
  }

  return (req, res) => {
    const state: RequestState = {};
    handle(req, res, state).catch((err: unknown) => {
      if (res.headersSent) return void res.end();
      if (err instanceof HttpError) {
        // Close after errors that may leave an unread request body behind.
        send(res, { status: err.status, json: { error: { code: err.code, message: err.message } } }, state, err.status === 413);
        return;
      }
      console.error(err);
      send(res, { status: 500, json: { error: { code: 'INTERNAL', message: 'Internal server error' } } }, state);
    });
  };
}
