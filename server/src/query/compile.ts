import { HttpError } from '../http/router.ts';
import { parseSelect, type SelectNode } from './parseSelect.ts';
import type { Schema } from './schema.ts';

export type Filter =
  | { col: string; op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'ilike'; value: string | number | boolean }
  | { col: string; op: 'is'; value: null | boolean }
  | { col: string; op: 'in'; value: (string | number)[] }
  | { not: Filter }
  | { or: Filter[] };

export type QueryRequest = {
  table: string;
  action: 'select' | 'insert' | 'update' | 'delete';
  select?: string;
  filters?: Filter[];
  order?: { col: string; ascending: boolean }[];
  limit?: number;
  single?: 'one' | 'maybe';
  count?: 'exact';
  head?: boolean;
  values?: Record<string, unknown> | Record<string, unknown>[];
  returning?: string;
  // Inserts only: 'ignore' skips rows that hit a unique index instead of failing (on conflict do nothing).
  onConflict?: 'ignore';
};

// 'bulk' is an allow-listed bulk update: one row { n } holding how many rows matched (counted up
// to maxRows + 1). When n > maxRows the update changed nothing and the route refuses it.
export type CompiledQuery =
  | { text: string; values: unknown[]; shape: 'rows' | 'count' }
  | { text: string; values: unknown[]; shape: 'bulk'; maxRows: number };

// Identifiers reach SQL only after an exact allow-list match AND this pattern,
// so wrapping in double quotes (and using them as string-literal keys) can never break out.
const IDENT = /^[a-z_][a-z0-9_]*$/;
const MAX_FILTER_DEPTH = 16;

const BINARY_OPS: Record<string, string> = {
  eq: '=',
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  like: 'like',
  ilike: 'ilike',
};

const fail = (code: string, message: string): never => {
  throw new HttpError(400, code, message);
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const own = <T>(rec: Record<string, T> | undefined, key: string): T | undefined =>
  rec !== undefined && Object.hasOwn(rec, key) ? rec[key] : undefined;

// Returns the quoted identifier for an allow-listed column of `table`.
function col(schema: Schema, table: string, name: unknown): string {
  if (typeof name !== 'string') return fail('BAD_REQUEST', 'column name must be a string');
  const cols = own(schema.columns, table);
  if (!cols || !cols.has(name) || !IDENT.test(name)) return fail('UNKNOWN_COLUMN', `unknown column ${table}.${name}`);
  return `"${name}"`;
}

function tableIdent(schema: Schema, table: unknown): string {
  if (typeof table !== 'string') return fail('BAD_REQUEST', 'table must be a string');
  if (!own(schema.columns, table) || !IDENT.test(table)) return fail('UNKNOWN_TABLE', `unknown table ${table}`);
  return `"${table}"`;
}

const isScalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

// json/jsonb columns always get JSON text: node-postgres would otherwise send a JS array
// as a Postgres array literal. null/undefined pass through so SQL NULL still works.
function bindValue(schema: Schema, table: string, column: string, v: unknown): unknown {
  if (v === null || v === undefined || !own(schema.jsonColumns, table)?.has(column)) return v;
  return JSON.stringify(v);
}

class Params {
  values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

function compileFilter(f: unknown, schema: Schema, table: string, p: Params, depth: number): string {
  if (depth > MAX_FILTER_DEPTH) return fail('BAD_FILTER', 'filter nesting too deep');
  if (!isObject(f)) return fail('BAD_FILTER', 'filter must be an object');
  if (Object.hasOwn(f, 'not')) return `not (${compileFilter(f.not, schema, table, p, depth + 1)})`;
  if (Object.hasOwn(f, 'or')) {
    if (!Array.isArray(f.or) || f.or.length === 0) return fail('BAD_FILTER', 'or needs a non-empty array');
    return `(${f.or.map((g) => compileFilter(g, schema, table, p, depth + 1)).join(' or ')})`;
  }
  if (typeof f.col !== 'string' || typeof f.op !== 'string') return fail('BAD_FILTER', 'filter needs col and op');
  const ref = 't0.' + col(schema, table, f.col);
  const { op, value } = f;
  if (op === 'is') {
    if (value === null) return `${ref} is null`;
    if (value === true) return `${ref} is true`;
    if (value === false) return `${ref} is false`;
    return fail('BAD_FILTER', 'is takes null, true or false');
  }
  if (op === 'in') {
    if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' || typeof v === 'number')) {
      return fail('BAD_FILTER', 'in takes an array of strings or numbers');
    }
    if (value.length === 0) return 'false';
    return `${ref} = any(${p.add(value.map((v) => bindValue(schema, table, f.col as string, v)))})`;
  }
  const sqlOp = own(BINARY_OPS, op);
  if (sqlOp === undefined) return fail('BAD_FILTER', `unknown operator ${op}`);
  if (!isScalar(value)) return fail('BAD_FILTER', `${op} takes a string, number or boolean`);
  return `${ref} ${sqlOp} ${p.add(bindValue(schema, table, f.col, value))}`;
}

function compileWhere(filters: unknown, schema: Schema, table: string, p: Params): string {
  if (filters === undefined) return '';
  if (!Array.isArray(filters)) return fail('BAD_FILTER', 'filters must be an array');
  if (filters.length === 0) return '';
  return ' where ' + filters.map((f) => compileFilter(f, schema, table, p, 0)).join(' and ');
}

// A JSON value for one embedded row: row_to_json for '*', json_build_object for listed columns.
function rowJson(schema: Schema, table: string, alias: string, cols: '*' | string[]): string {
  if (cols === '*') return `row_to_json(${alias})`;
  const pairs = cols.map((c) => {
    const q = col(schema, table, c);
    return `'${c}', ${alias}.${q}`; // c passed the allow-list and IDENT, so it is a safe literal
  });
  return `json_build_object(${pairs.join(', ')})`;
}

// The select list for `node` over `table` aliased as `base` (t0 for selects, m for the
// mutation CTE): base columns, then one correlated subselect per embed. Adds no params.
function selectList(node: SelectNode, schema: Schema, table: string, base: 't0' | 'm'): string {
  const list: string[] = [];
  if (node.cols === '*') list.push(`${base}.*`);
  else for (const c of node.cols) list.push(`${base}.${col(schema, table, c)}`);

  node.embeds.forEach((e, i) => {
    const rel = own(own(schema.relations, table), e.rel);
    if (!rel) return fail('UNKNOWN_RELATION', `unknown relation ${table}.${e.rel}`);
    const a = `t${i + 1}`;
    const rt = tableIdent(schema, rel.table);
    const on = `${a}.${col(schema, rel.table, rel.foreignCol)} = ${base}.${col(schema, table, rel.localCol)}`;
    const json = rowJson(schema, rel.table, a, e.cols);
    const sub =
      rel.kind === 'one'
        ? `(select ${json} from ${rt} ${a} where ${on})`
        : `coalesce((select json_agg(${json}) from ${rt} ${a} where ${on}), '[]'::json)`;
    list.push(`${sub} as ${rt}`);
  });
  return list.join(', ');
}

function compileSelect(q: Record<string, unknown>, schema: Schema, table: string, p: Params): CompiledQuery {
  const t = tableIdent(schema, table);
  if (q.values !== undefined || q.returning !== undefined) fail('UNSUPPORTED', 'values/returning are for mutations');
  if (q.onConflict !== undefined) fail('UNSUPPORTED', 'onConflict is only supported on insert');
  if (q.limit !== undefined && (!Number.isInteger(q.limit) || (q.limit as number) < 1 || (q.limit as number) > 1000)) {
    fail('BAD_LIMIT', 'limit must be an integer from 1 to 1000');
  }
  if (q.single !== undefined && q.single !== 'one' && q.single !== 'maybe') fail('BAD_REQUEST', 'bad single');
  if (q.head !== undefined && q.head !== true && q.head !== false) fail('BAD_REQUEST', 'bad head');

  if (q.count !== undefined || q.head === true) {
    if (q.count !== 'exact' || q.head !== true || q.single !== undefined) {
      fail('UNSUPPORTED', "count is only supported as count:'exact' with head:true");
    }
    const where = compileWhere(q.filters, schema, table, p);
    return { text: `select count(*)::int as count from ${t} t0${where}`, values: p.values, shape: 'count' };
  }

  if (q.select !== undefined && typeof q.select !== 'string') fail('BAD_REQUEST', 'select must be a string');
  const node = parseSelect((q.select as string | undefined) ?? '*');
  let text = `select ${selectList(node, schema, table, 't0')} from ${t} t0` + compileWhere(q.filters, schema, table, p);

  if (q.order !== undefined) {
    if (!Array.isArray(q.order)) fail('BAD_REQUEST', 'order must be an array');
    const parts = (q.order as unknown[]).map((o) => {
      if (!isObject(o) || typeof o.ascending !== 'boolean') return fail('BAD_REQUEST', 'order needs col and ascending');
      return `t0.${col(schema, table, o.col)} ${o.ascending ? 'asc' : 'desc'}`;
    });
    if (parts.length) text += ` order by ${parts.join(', ')}`;
  }
  if (q.limit !== undefined) text += ` limit ${p.add(q.limit)}`;
  else if (q.single !== undefined) text += ' limit 2';
  return { text, values: p.values, shape: 'rows' };
}

// Adds what `returning` asks for to a compiled insert/update/delete `stmt`. Without embeds
// this is a plain returning clause. With embeds the mutation becomes a CTE and each embed
// is correlated to its rows:
//   with m as (<stmt> returning *) select <cols of m>, <embed subselects> from m
// Embeds add no params, so the mutation's $n numbering is unchanged.
function withReturning(stmt: string, q: Record<string, unknown>, schema: Schema, table: string): string {
  if (q.returning === undefined) {
    if (q.single !== undefined) fail('UNSUPPORTED', 'single on a mutation needs returning');
    return stmt;
  }
  if (typeof q.returning !== 'string') return fail('BAD_REQUEST', 'returning must be a string');
  if (q.single !== undefined && q.single !== 'one' && q.single !== 'maybe') fail('BAD_REQUEST', 'bad single');
  const node = parseSelect(q.returning);
  if (node.embeds.length) return `with m as (${stmt} returning *) select ${selectList(node, schema, table, 'm')} from m`;
  if (node.cols === '*') return `${stmt} returning *`;
  return `${stmt} returning ` + node.cols.map((c) => col(schema, table, c)).join(', ');
}

// A delete or update through /api/query must name its rows by primary key: a top-level `id eq` or
// `id in` filter. Top-level filters are ANDed, so any other filter beside it can only narrow the set;
// a filter that matches every row (id-less, like '%', neq, not, or) can never be what limits it.
// Bulk deletes belong server-side, not in this endpoint. Bulk updates are allowed only in the
// shapes listed in BULK_UPDATES below.
const MAX_IDS = 100;

// The top-level `id eq` / `id in` filter, if there is one.
function idFilter(filters: unknown[]): Record<string, unknown> | undefined {
  // `not`/`or` win over col/op in compileFilter, so an object carrying either is not an id filter.
  return filters.find(
    (f) =>
      isObject(f) &&
      !Object.hasOwn(f, 'not') &&
      !Object.hasOwn(f, 'or') &&
      f.col === 'id' &&
      (f.op === 'eq' || f.op === 'in'),
  ) as Record<string, unknown> | undefined;
}

const tooManyIds = (f: Record<string, unknown>) => f.op === 'in' && Array.isArray(f.value) && f.value.length > MAX_IDS;

function requireDeleteById(filters: unknown[]): void {
  const byId = idFilter(filters);
  if (!byId) return fail('DELETE_NEEDS_ID', 'delete must filter by id (id eq, or id in)');
  if (tooManyIds(byId)) fail('DELETE_TOO_MANY', `delete takes at most ${MAX_IDS} ids at a time`);
}

// The bulk updates the app sends (alc-qts). Anything else must filter by id. A rule matches when
// the update sets only `set` columns (a pinned column must be set, to exactly that value) and carries every
// `where` column as a top-level `col eq <string or number>` filter (a pinned value must match).
// Other top-level filters are allowed: they are ANDed, so they can only narrow the rows.
// ANY means "any string or number" (a filter) or "any value" (a set column).
const ANY = Symbol('any');
type Pin = string | typeof ANY;
export type BulkUpdateRule = {
  name: string;
  table: string;
  set: Readonly<Record<string, Pin>>;
  where: Readonly<Record<string, Pin>>;
};

export const BULK_UPDATES: readonly BulkUpdateRule[] = [
  {
    // src/hooks/useRecurringSchedules.ts useDeleteRecurringSchedule (every future date): cancel one
    // schedule's still-scheduled visits. (useSkipWeek now updates its one job by id.)
    name: "cancel a recurring schedule's scheduled visits",
    table: 'jobs',
    set: { status: 'cancelled', notes: ANY },
    where: { recurring_schedule_id: ANY, status: 'scheduled' },
  },
  {
    // src/hooks/useRecurringSchedules.ts pauseSchedule (alc-a66): cancel one schedule's
    // still-scheduled visits, marked as cancelled by the pause so resuming can put back exactly
    // these. Resuming puts them back by id (id in), so no bulk rule restores anything.
    name: "pause a recurring schedule's scheduled visits",
    table: 'jobs',
    set: { status: 'cancelled', cancel_reason: 'paused' },
    where: { recurring_schedule_id: ANY, status: 'scheduled' },
  },
];

// The most rows one allowed bulk update may change; more and it is refused, changing nothing.
export const BULK_UPDATE_MAX_ROWS = 100;

function matchesBulkRule(rule: BulkUpdateRule, table: string, values: Record<string, unknown>, filters: unknown[]): boolean {
  if (rule.table !== table) return false;
  for (const [k, v] of Object.entries(values)) {
    const pin = own(rule.set, k);
    if (pin === undefined) return false;
    if (pin !== ANY && v !== pin) return false;
  }
  // A pinned set column is required: the rule is about setting it to that value.
  if (!Object.entries(rule.set).every(([k, pin]) => pin === ANY || Object.hasOwn(values, k))) return false;
  return Object.entries(rule.where).every(([c, pin]) =>
    filters.some(
      (f) =>
        isObject(f) &&
        !Object.hasOwn(f, 'not') &&
        !Object.hasOwn(f, 'or') &&
        f.col === c &&
        f.op === 'eq' &&
        (typeof f.value === 'string' || typeof f.value === 'number') &&
        (pin === ANY || f.value === pin),
    ),
  );
}

// alc-dfl: an invoice's payment state changes only through the payment routes (record-payment,
// delete-invoice, record-refund, create-payment-intent, send-invoice) and the Stripe webhook. They
// void the Stripe invoice texted to the customer first, so it cannot be paid a second time; an
// update or insert through /api/query would skip that. The app never writes these columns itself.
// An invoice is never hard-deleted through /api/query either (alc-85m).
export const SERVER_OWNED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  invoices: [
    'payment_status',
    'payment_method',
    'amount_paid',
    'paid_at',
    'stripe_payment_intent_id',
    'stripe_payment_status',
    'stripe_invoice_id',
    'stripe_invoice_url',
    'payment_conflict',
    'payment_conflict_note',
  ],
};

function refuseServerOwned(table: string, values: Record<string, unknown>): void {
  const owned = own(SERVER_OWNED_COLUMNS, table);
  const hit = owned && Object.keys(values).find((k) => owned.includes(k));
  if (hit) fail('COLUMN_NOT_WRITABLE', `${table}.${hit} changes only through the payment routes`);
}

function compileMutation(q: Record<string, unknown>, schema: Schema, table: string, p: Params): CompiledQuery {
  const t = tableIdent(schema, table);
  // Absent, empty arrays and head:false are tolerated so a client builder can always send them.
  const given = (v: unknown) => v !== undefined && v !== false && !(Array.isArray(v) && v.length === 0);
  for (const k of ['order', 'limit', 'count', 'head'] as const) {
    if (given(q[k])) fail('UNSUPPORTED', `${k} is only supported on select`);
  }
  // `select` is ignored on mutations: `returning` says which columns come back.
  if (q.onConflict !== undefined && q.action !== 'insert') fail('UNSUPPORTED', 'onConflict is only supported on insert');
  if (q.onConflict !== undefined && q.onConflict !== 'ignore') fail('BAD_REQUEST', "onConflict must be 'ignore'");
  if (q.action === 'insert') {
    const onConflict = q.onConflict === 'ignore' ? ' on conflict do nothing' : '';
    if (given(q.filters)) fail('UNSUPPORTED', 'insert does not take filters');
    const rows = Array.isArray(q.values) ? q.values : [q.values];
    if (rows.length === 0 || !rows.every(isObject)) fail('BAD_VALUES', 'values must be an object or a non-empty array of objects');
    const keys: string[] = [];
    for (const r of rows as Record<string, unknown>[]) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
    for (const r of rows as Record<string, unknown>[]) refuseServerOwned(table, r);
    const quoted = keys.map((k) => col(schema, table, k));
    if (keys.length === 0) {
      if (rows.length > 1) fail('BAD_VALUES', 'multiple empty rows are not supported');
      return { text: withReturning(`insert into ${t} default values${onConflict}`, q, schema, table), values: p.values, shape: 'rows' };
    }
    const tuples = (rows as Record<string, unknown>[]).map(
      (r) => `(${keys.map((k) => (Object.hasOwn(r, k) ? p.add(bindValue(schema, table, k, r[k])) : 'default')).join(', ')})`,
    );
    return {
      text: withReturning(`insert into ${t} (${quoted.join(', ')}) values ${tuples.join(', ')}${onConflict}`, q, schema, table),
      values: p.values,
      shape: 'rows',
    };
  }

  const hasFilters = Array.isArray(q.filters) && q.filters.length > 0;
  if (q.action === 'update') {
    if (!isObject(q.values) || Object.keys(q.values).length === 0) fail('BAD_VALUES', 'update needs one non-empty object');
    const values = q.values as Record<string, unknown>;
    refuseServerOwned(table, values);
    const sets = Object.keys(values).map((k) => `${col(schema, table, k)} = ${p.add(bindValue(schema, table, k, values[k]))}`);
    if (!hasFilters) fail('MISSING_FILTER', 'update requires at least one filter');
    const filters = q.filters as unknown[];
    const byId = idFilter(filters);
    if (byId) {
      if (tooManyIds(byId)) fail('UPDATE_TOO_MANY', `update takes at most ${MAX_IDS} ids at a time`);
      const where = compileWhere(filters, schema, table, p);
      return { text: withReturning(`update ${t} t0 set ${sets.join(', ')}${where}`, q, schema, table), values: p.values, shape: 'rows' };
    }
    if (!BULK_UPDATES.some((rule) => matchesBulkRule(rule, table, values, filters))) {
      fail('UPDATE_NEEDS_ID', 'update must filter by id (id eq, or id in), or be one of the allowed bulk updates');
    }
    if (q.returning !== undefined || q.single !== undefined) fail('UNSUPPORTED', 'a bulk update takes no returning or single');
    // One statement, one snapshot: count the matching rows (up to the cap + 1), and update only
    // when the count is within the cap. The where text is reused, so its $n params are shared.
    const where = compileWhere(filters, schema, table, p);
    const max = BULK_UPDATE_MAX_ROWS;
    const text =
      `with "cap" as (select count(*)::int as n from (select 1 from ${t} t0${where} limit ${max + 1}) s), ` +
      `"m" as (update ${t} t0 set ${sets.join(', ')}${where} and (select n from "cap") <= ${max} returning 1) ` +
      'select (select n from "cap") as n';
    return { text, values: p.values, shape: 'bulk', maxRows: max };
  }

  // Customers are archived, never deleted (alc-krf, alc-qbw): a delete would cascade away their photos,
  // notes, services and schedules. Archive is an update of archived_at.
  if (table === 'customers') fail('DELETE_NOT_ALLOWED', 'customers cannot be deleted; archive them instead');
  // alc-85m: an invoice is voided through delete-invoice (it voids the texted payment link, then
  // sets deleted_at); a hard delete here would lose the payment record and leave the link payable.
  if (table === 'invoices') fail('DELETE_NOT_ALLOWED', 'invoices cannot be deleted here; use the delete invoice route');
  if (q.values !== undefined) fail('UNSUPPORTED', 'delete does not take values');
  if (!hasFilters) fail('MISSING_FILTER', 'delete requires at least one filter');
  requireDeleteById(q.filters as unknown[]);
  const where = compileWhere(q.filters, schema, table, p);
  return { text: withReturning(`delete from ${t} t0${where}`, q, schema, table), values: p.values, shape: 'rows' };
}

export function compileQuery(q: QueryRequest, schema: Schema): CompiledQuery {
  const req = q as unknown as Record<string, unknown>;
  if (!isObject(req)) return fail('BAD_REQUEST', 'query must be an object');
  if (typeof req.table !== 'string') return fail('BAD_REQUEST', 'table must be a string');
  const p = new Params();
  switch (req.action) {
    case 'select':
      return compileSelect(req, schema, req.table, p);
    case 'insert':
    case 'update':
    case 'delete':
      return compileMutation(req, schema, req.table, p);
    default:
      return fail('BAD_REQUEST', 'action must be select, insert, update or delete');
  }
}
