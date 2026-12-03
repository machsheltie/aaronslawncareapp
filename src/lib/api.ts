// Browser query client for the Railway server. Mimics the subset of the
// supabase-js query builder the app uses; results are `{ data, error }` and
// errors are returned, never thrown.

export class ApiError extends Error {
  code: string
  status: number
  context?: Response

  constructor(message: string, code: string, status: number, context?: Response) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.context = context
  }
}

type Listener = () => void
const unauthListeners = new Set<Listener>()

/** Register a callback fired on any 401 from /api/* (except /api/auth/login). Returns an unsubscribe fn. */
export function onUnauthenticated(cb: Listener): () => void {
  unauthListeners.add(cb)
  return () => {
    unauthListeners.delete(cb)
  }
}

/** Shared fetch: same-origin credentials, JSON content type for string bodies, 401 notification. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const res = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: Object.fromEntries(headers.entries())
  })
  if (res.status === 401 && path.startsWith('/api/') && path !== '/api/auth/login') {
    unauthListeners.forEach((cb) => {
      try {
        cb()
      } catch {
        // a faulty listener must not break the request or other listeners
      }
    })
  }
  return res
}

/** Build an ApiError from a non-2xx reply; tolerates `{error:{code,message}}` and `{error:'text'}`. */
export async function toApiError(res: Response): Promise<ApiError> {
  let message = res.statusText || `Request failed (${res.status})`
  let code = 'ERROR'
  try {
    const body = await res.clone().json()
    const e = body?.error
    if (typeof e === 'string') {
      message = e
    } else if (e && typeof e === 'object') {
      if (typeof e.message === 'string') message = e.message
      if (typeof e.code === 'string') code = e.code
    }
  } catch {
    // non-JSON body: keep defaults
  }
  return new ApiError(message, code, res.status, res)
}

type Filter =
  | { col: string; op: string; value: unknown }
  | { not: Filter }
  | { or: Filter[] }

export type OrFilter = { col: string; op: 'eq' | 'ilike'; value: string }

export type QueryResult = { data: any; error: Error | null; count?: number | null }

class QueryBuilder implements PromiseLike<QueryResult> {
  private action: 'select' | 'insert' | 'update' | 'delete' = 'select'
  private selectStr?: string
  private returning?: string
  private values?: object | object[]
  private filters: Filter[] = []
  private orders: { col: string; ascending: boolean }[] = []
  private limitN?: number
  private singleMode?: 'one'
  private countMode?: 'exact'
  private head?: boolean
  private onConflict?: 'ignore'

  constructor(private table: string) {}

  select(columns = '*', opts?: { count?: 'exact'; head?: boolean }): this {
    if (this.action === 'insert' || this.action === 'update') {
      this.returning = columns
    } else {
      this.action = 'select'
      this.selectStr = columns
      if (opts?.count) this.countMode = opts.count
      if (opts?.head) this.head = true
    }
    return this
  }

  /** `ignoreConflicts` skips rows that hit a unique index instead of failing (on conflict do nothing). */
  insert(values: object | object[], opts?: { ignoreConflicts?: boolean }): this {
    this.action = 'insert'
    this.values = values
    if (opts?.ignoreConflicts) this.onConflict = 'ignore'
    return this
  }

  update(values: object): this {
    this.action = 'update'
    this.values = values
    return this
  }

  delete(): this {
    this.action = 'delete'
    return this
  }

  private addFilter(col: string, op: string, value: unknown): this {
    this.filters.push({ col, op, value })
    return this
  }

  eq(col: string, value: unknown): this {
    return this.addFilter(col, 'eq', value)
  }
  neq(col: string, value: unknown): this {
    return this.addFilter(col, 'neq', value)
  }
  gte(col: string, value: unknown): this {
    return this.addFilter(col, 'gte', value)
  }
  lte(col: string, value: unknown): this {
    return this.addFilter(col, 'lte', value)
  }

  lt(col: string, value: unknown): this {
    return this.addFilter(col, 'lt', value)
  }
  like(col: string, value: unknown): this {
    return this.addFilter(col, 'like', value)
  }
  in(col: string, values: unknown[]): this {
    return this.addFilter(col, 'in', values)
  }
  is(col: string, value: null): this {
    return this.addFilter(col, 'is', value)
  }

  not(col: string, op: 'is', value: null): this {
    this.filters.push({ not: { col, op, value } })
    return this
  }

  or(filters: OrFilter[]): this {
    this.filters.push({ or: filters.map((f) => ({ col: f.col, op: f.op, value: f.value })) })
    return this
  }

  order(col: string, opts?: { ascending?: boolean }): this {
    this.orders.push({ col, ascending: opts?.ascending ?? true })
    return this
  }

  limit(n: number): this {
    this.limitN = n
    return this
  }

  single(): this {
    this.singleMode = 'one'
    return this
  }

  private body(): Record<string, unknown> {
    const b: Record<string, unknown> = { table: this.table, action: this.action }
    if (this.action === 'select' && this.selectStr !== undefined) b.select = this.selectStr
    if (this.values !== undefined) b.values = this.values
    if (this.filters.length) b.filters = this.filters
    if (this.orders.length) b.order = this.orders
    if (this.limitN !== undefined) b.limit = this.limitN
    if (this.returning !== undefined) b.returning = this.returning
    if (this.onConflict) b.onConflict = this.onConflict
    if (this.singleMode) b.single = this.singleMode
    if (this.countMode) b.count = this.countMode
    if (this.head) b.head = true
    return b
  }

  private async execute(): Promise<QueryResult> {
    try {
      const res = await apiFetch('/api/query', {
        method: 'POST',
        body: JSON.stringify(this.body())
      })
      if (!res.ok) {
        return { data: null, error: await toApiError(res) }
      }
      const json = await res.json()
      const out: QueryResult = { data: json?.data ?? null, error: null }
      if (json && 'count' in json) out.count = json.count
      return out
    } catch (e) {
      return { data: null, error: e instanceof Error ? e : new Error(String(e)) }
    }
  }

  then<R1 = QueryResult, R2 = never>(
    onfulfilled?: ((value: QueryResult) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: any) => R2 | PromiseLike<R2>) | null
  ): PromiseLike<R1 | R2> {
    return this.execute().then(onfulfilled, onrejected)
  }
}

const MAX_UPLOAD_BYTES = 6_000_000

const FUNCTION_ROUTES: Record<string, string> = {
  'create-payment-intent': '/api/stripe/create-payment-intent',
  'send-invoice-sms': '/api/stripe/send-invoice',
  'record-payment': '/api/stripe/record-payment',
  'delete-invoice': '/api/stripe/delete-invoice',
  'record-refund': '/api/stripe/record-refund'
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e))
}

async function postJson(path: string, body: unknown): Promise<QueryResult> {
  try {
    const res = await apiFetch(path, { method: 'POST', body: JSON.stringify(body) })
    if (!res.ok) return { data: null, error: await toApiError(res) }
    const json = await res.json()
    return { data: json?.data ?? null, error: null }
  } catch (e) {
    return { data: null, error: asError(e) }
  }
}

const storage = {
  from(bucket: string) {
    return {
      async upload(path: string, file: Blob, _opts?: unknown): Promise<QueryResult> {
        if (file.size > MAX_UPLOAD_BYTES) {
          return {
            data: null,
            error: new ApiError('Photo is too large to upload (max 6 MB).', 'FILE_TOO_LARGE', 413)
          }
        }
        try {
          const qs = `bucket=${encodeURIComponent(bucket)}&path=${encodeURIComponent(path)}`
          const res = await apiFetch(`/api/storage/upload?${qs}`, {
            method: 'POST',
            body: file,
            headers: { 'Content-Type': file.type || 'application/octet-stream' }
          })
          if (!res.ok) return { data: null, error: await toApiError(res) }
          const json = await res.json()
          return { data: json?.data ?? null, error: null }
        } catch (e) {
          return { data: null, error: asError(e) }
        }
      },
      remove(paths: string[]): Promise<QueryResult> {
        return postJson('/api/storage/remove', { bucket, paths })
      },
      createSignedUrl(path: string, expiresIn: number): Promise<QueryResult> {
        return postJson('/api/storage/sign', { bucket, path, expiresIn })
      }
    }
  }
}

const functions = {
  /** Mimics supabase.functions.invoke: raw 2xx JSON as `data`; non-2xx as ApiError with the raw Response in `context`. */
  async invoke(name: string, opts: { body?: unknown } = {}): Promise<QueryResult> {
    const route = FUNCTION_ROUTES[name]
    if (!route) return { data: null, error: new Error(`Unknown function: ${name}`) }
    try {
      const res = await apiFetch(route, { method: 'POST', body: JSON.stringify(opts.body ?? {}) })
      if (!res.ok) return { data: null, error: await toApiError(res) }
      return { data: await res.json(), error: null }
    } catch (e) {
      return { data: null, error: asError(e) }
    }
  }
}

export const api = {
  from(table: string): QueryBuilder {
    return new QueryBuilder(table)
  },
  storage,
  functions
}
