// A fake of `api` from '@/lib/api' for component tests. Records every query and lets the test decide
// the reply per call. Plain functions only: the vitest config resets vi.fn() between tests.

export type FakeOp = {
  table: string
  action: 'select' | 'insert' | 'update' | 'delete'
  values?: unknown
  or?: { col: string; op: string; value: string }[]
}
export type FakeResult = { data: unknown; error: Error | null }

class Builder implements PromiseLike<FakeResult> {
  private op: FakeOp
  constructor(table: string) {
    this.op = { table, action: 'select' }
  }
  private setAction(action: FakeOp['action'], values?: unknown) {
    if (action !== 'select' || this.op.values === undefined) this.op.action = action
    if (values !== undefined) this.op.values = values
    return this
  }
  select() { return this }
  insert(values: unknown) { return this.setAction('insert', values) }
  update(values: unknown) { return this.setAction('update', values) }
  delete() { return this.setAction('delete') }
  or(filters: FakeOp['or']) { this.op.or = filters; return this }
  eq() { return this }
  neq() { return this }
  is() { return this }
  not() { return this }
  in() { return this }
  ilike() { return this }
  like() { return this }
  order() { return this }
  limit() { return this }
  single() { return this.run() }
  maybeSingle() { return this.run() }
  private run(): Promise<FakeResult> {
    const op = { ...this.op }
    fakeApi.calls.push(op)
    return Promise.resolve(fakeApi.respond(op))
  }
  then<A = FakeResult, B = never>(
    onfulfilled?: ((value: FakeResult) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return this.run().then(onfulfilled, onrejected)
  }
}

export const fakeApi = {
  calls: [] as FakeOp[],
  respond: (_op: FakeOp): FakeResult => ({ data: [], error: null }),
  reset() {
    this.calls = []
    this.respond = () => ({ data: [], error: null })
  },
  api: { from: (table: string) => new Builder(table) },
  inserts(table: string) {
    return this.calls.filter((c) => c.table === table && c.action === 'insert')
  },
}
