import { isIP } from 'node:net';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { Db } from './db.ts';
import type { Config } from './config.ts';
import { createRouter, HttpError, type Ctx, type Reply, type Router } from './http/router.ts';
import { readJson, readRaw } from './http/body.ts';
import { parseCookies } from './http/cookies.ts';

const BODY_LIMIT = 1_000_000;
// Longest textual IPv6 address (an IPv4-mapped one).
const MAX_IP_LENGTH = 45;

const isIpLiteral = (s: string): boolean => s.length <= MAX_IP_LENGTH && isIP(s) !== 0;

export function createApp(deps: {
  db: Db;
  config: Config;
  resolveUser(token: string | undefined): Promise<Ctx['user']>;
  routes: (r: Router) => void;
}): RequestListener {
  const router = createRouter();
  router.add('GET', '/api/health', async () => ({ status: 200, json: { ok: true } }));
  deps.routes(router);

  function send(res: ServerResponse, reply: Reply, close = false): void {
    const body = reply.json === undefined ? '' : JSON.stringify(reply.json);
    res.writeHead(reply.status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...(close ? { Connection: 'close' } : {}),
      ...reply.headers,
    });
    res.end(body);
  }

  function clientIp(req: IncomingMessage): string {
    // Netlify's /api/* proxy puts only its own egress and Railway's edge in X-Forwarded-For;
    // the visitor's address arrives in x-nf-client-connection-ip. Like X-Forwarded-For, a
    // direct caller can forge it; the per-email login limit holds either way.
    // Whatever the source, only an IPv4/IPv6 literal of at most 45 characters is kept (it is stored
    // per login attempt); anything else falls through to the next source, and finally the socket.
    const nf = req.headers['x-nf-client-connection-ip'];
    if (typeof nf === 'string' && isIpLiteral(nf.trim())) return nf.trim();
    const xff = req.headers['x-forwarded-for'];
    const entries = (Array.isArray(xff) ? xff.join(',') : (xff ?? ''))
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean);
    const hops = deps.config.trustedProxyHops;
    const picked = entries.length >= hops ? entries[entries.length - hops] : entries[0];
    if (picked && isIpLiteral(picked)) return picked;
    const socketIp = req.socket.remoteAddress ?? '';
    return isIpLiteral(socketIp) ? socketIp : '';
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
    const user = await deps.resolveUser(cookies.alc_session);
    if (route.auth && !user) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in required');

    let body: unknown;
    if (!safe) body = route.rawBody === undefined ? await readJson(req, BODY_LIMIT) : await readRaw(req, route.rawBody);
    send(res, await route.handler({ req, url, ip: clientIp(req), cookies, body, user }));
  }

  return (req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) return void res.end();
      if (err instanceof HttpError) {
        // Close after errors that may leave an unread request body behind.
        send(res, { status: err.status, json: { error: { code: err.code, message: err.message } } }, err.status === 413);
        return;
      }
      console.error(err);
      send(res, { status: 500, json: { error: { code: 'INTERNAL', message: 'Internal server error' } } });
    });
  };
}
