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
};

export type Reply = {
  status: number;
  json?: unknown;
  headers?: Record<string, string | string[]>;
};

export type Handler = (ctx: Ctx) => Promise<Reply>;

type Route = { handler: Handler; auth: boolean };

export function createRouter() {
  const routes = new Map<string, Route>();
  return {
    add(method: string, path: string, handler: Handler, opts?: { auth?: boolean }): void {
      routes.set(`${method.toUpperCase()} ${path}`, { handler, auth: opts?.auth ?? false });
    },
    match(method: string, path: string): Route | undefined {
      return routes.get(`${method.toUpperCase()} ${path}`);
    },
  };
}

export type Router = ReturnType<typeof createRouter>;
