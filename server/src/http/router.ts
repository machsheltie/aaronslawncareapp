import type { IncomingMessage } from 'node:http';

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

export type Ctx = {
  req: IncomingMessage;
  url: URL;
  ip: string;
  cookies: Record<string, string>;
  body: unknown;
  user: { id: string; email: string } | null;
  // Named path segments of a route like /api/quote-visits/:id/convert (empty for exact paths).
  params: Record<string, string>;
};

export type Reply = {
  status: number;
  json?: unknown;
  headers?: Record<string, string | string[]>;
};

export type Handler = (ctx: Ctx) => Promise<Reply>;

// rawBody: ctx.body is the request bytes as a Buffer (at most that many; 413 past it), not parsed JSON.
// skipOrigin: a non-GET request needs no matching Origin header (for server-to-server callers like Stripe).
export type RouteOptions = { auth?: boolean; rawBody?: number; skipOrigin?: boolean };

type Route = { handler: Handler; auth: boolean; rawBody?: number; skipOrigin: boolean };
type Matched = Route & { params: Record<string, string> };
// A path with `:name` segments; each one matches exactly one non-empty segment.
type Pattern = { method: string; segments: string[]; route: Route };

function matchSegments(pattern: string[], path: string[]): Record<string, string> | null {
  if (pattern.length !== path.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const want = pattern[i];
    if (!want.startsWith(':')) {
      if (want !== path[i]) return null;
      continue;
    }
    if (path[i] === '') return null;
    try {
      params[want.slice(1)] = decodeURIComponent(path[i]);
    } catch {
      return null; // malformed percent-encoding
    }
  }
  return params;
}

export function createRouter() {
  const routes = new Map<string, Route>();
  const patterns: Pattern[] = [];
  return {
    add(method: string, path: string, handler: Handler, opts?: RouteOptions): void {
      const route: Route = {
        handler,
        auth: opts?.auth ?? false,
        rawBody: opts?.rawBody,
        skipOrigin: opts?.skipOrigin ?? false,
      };
      if (path.includes('/:')) patterns.push({ method: method.toUpperCase(), segments: path.split('/'), route });
      else routes.set(`${method.toUpperCase()} ${path}`, route);
    },
    // An exact path wins; otherwise the first :param pattern that fits, in the order added.
    match(method: string, path: string): Matched | undefined {
      const upper = method.toUpperCase();
      const exact = routes.get(`${upper} ${path}`);
      if (exact) return { ...exact, params: {} };
      const segments = path.split('/');
      for (const p of patterns) {
        if (p.method !== upper) continue;
        const params = matchSegments(p.segments, segments);
        if (params) return { ...p.route, params };
      }
      return undefined;
    },
  };
}

export type Router = ReturnType<typeof createRouter>;
