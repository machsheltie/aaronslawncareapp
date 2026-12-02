import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileQuery, type QueryRequest } from '../src/query/compile.ts';
import type { Schema } from '../src/query/schema.ts';

const schema: Schema = {
  columns: {
    customers: new Set(['id', 'name', 'phone', 'tags']),
    jobs: new Set(['id', 'customer_id', 'status', 'price', 'notes', 'recurring_schedule_id', 'scheduled_date', 'deleted_at']),
    invoices: new Set(['id', 'customer_id', 'deleted_at', 'notes']),
    equipment: new Set(['id', 'name']),
    maintenance_log: new Set(['id', 'equipment_id', 'notes']),
    quotes: new Set(['id', 'items', 'discounts']),
  },
  jsonColumns: {
    customers: new Set(),
    jobs: new Set(),
    invoices: new Set(),
    equipment: new Set(),
    maintenance_log: new Set(),
    quotes: new Set(['items', 'discounts']),
  },
  relations: {
    jobs: { customers: { kind: 'one', table: 'customers', localCol: 'customer_id', foreignCol: 'id' } },
    customers: { jobs: { kind: 'many', table: 'jobs', localCol: 'id', foreignCol: 'customer_id' } },
    equipment: {
      maintenance_log: { kind: 'many', table: 'maintenance_log', localCol: 'id', foreignCol: 'equipment_id' },
    },
    maintenance_log: { equipment: { kind: 'one', table: 'equipment', localCol: 'equipment_id', foreignCol: 'id' } },
  },
};

const c = (q: unknown) => compileQuery(q as QueryRequest, schema);

function rejects(q: unknown, status: number, code: string) {
  assert.throws(
    () => c(q),
    (e: unknown) => {
      const err = e as { status?: number; code?: string };
      assert.equal(err.code, code, JSON.stringify(q));
      assert.equal(err.status, status);
      return true;
    },
  );
}

// Loosely typed on purpose: many tests feed malformed requests.
const sel = (extra: Record<string, unknown> = {}) => ({ table: 'jobs', action: 'select', ...extra });

test('select star with no filters', () => {
  assert.deepEqual(c(sel()), { text: 'select t0.* from "jobs" t0', values: [], shape: 'rows' });
});

test('explicit columns are quoted and aliased', () => {
  assert.equal(c(sel({ select: 'id, status' })).text, 'select t0."id", t0."status" from "jobs" t0');
});

test('eq filter binds the value', () => {
  const q = c(sel({ filters: [{ col: 'status', op: 'eq', value: 'done' }] }));
  assert.equal(q.text, 'select t0.* from "jobs" t0 where t0."status" = $1');
  assert.deepEqual(q.values, ['done']);
});

test('comparison operators map to SQL and are ANDed', () => {
  const ops = [
    ['neq', '<>'],
    ['gt', '>'],
    ['gte', '>='],
    ['lt', '<'],
    ['lte', '<='],
  ] as const;
  const q = c(sel({ filters: ops.map(([op]) => ({ col: 'price', op, value: 5 })) }));
  assert.equal(
    q.text,
    'select t0.* from "jobs" t0 where t0."price" <> $1 and t0."price" > $2 and t0."price" >= $3 and t0."price" < $4 and t0."price" <= $5',
  );
  assert.deepEqual(q.values, [5, 5, 5, 5, 5]);
});

test('like and ilike pass the pattern through untouched', () => {
  const q = c(
    sel({
      filters: [
        { col: 'notes', op: 'like', value: '%a_b%' },
        { col: 'status', op: 'ilike', value: "%o'k%" },
      ],
    }),
  );
  assert.equal(q.text, 'select t0.* from "jobs" t0 where t0."notes" like $1 and t0."status" ilike $2');
  assert.deepEqual(q.values, ['%a_b%', "%o'k%"]);
});

test('in uses = any($n); empty in is false', () => {
  const q = c(sel({ filters: [{ col: 'status', op: 'in', value: ['a', 'b'] }] }));
  assert.equal(q.text, 'select t0.* from "jobs" t0 where t0."status" = any($1)');
  assert.deepEqual(q.values, [['a', 'b']]);
  const e = c(sel({ filters: [{ col: 'status', op: 'in', value: [] }] }));
  assert.equal(e.text, 'select t0.* from "jobs" t0 where false');
  assert.deepEqual(e.values, []);
});

test('is null / true / false take no parameter', () => {
  const q = c(
    sel({
      filters: [
        { col: 'notes', op: 'is', value: null },
        { col: 'status', op: 'is', value: true },
        { col: 'price', op: 'is', value: false },
      ],
    }),
  );
  assert.equal(
    q.text,
    'select t0.* from "jobs" t0 where t0."notes" is null and t0."status" is true and t0."price" is false',
  );
  assert.deepEqual(q.values, []);
});

test('or groups and not wrap', () => {
  const q = c(
    sel({
      filters: [
        { or: [{ col: 'status', op: 'eq', value: 'a' }, { col: 'status', op: 'eq', value: 'b' }] },
        { not: { col: 'notes', op: 'is', value: null } },
      ],
    }),
  );
  assert.equal(
    q.text,
    'select t0.* from "jobs" t0 where (t0."status" = $1 or t0."status" = $2) and not (t0."notes" is null)',
  );
  assert.deepEqual(q.values, ['a', 'b']);
});

test('many-to-one embed with columns is a json_build_object subselect', () => {
  const q = c(sel({ select: '*, customers(name, phone)' }));
  assert.equal(
    q.text,
    `select t0.*, (select json_build_object('name', t1."name", 'phone', t1."phone") from "customers" t1 where t1."id" = t0."customer_id") as "customers" from "jobs" t0`,
  );
});

test('many-to-one embed with star uses row_to_json', () => {
  const q = c(sel({ select: 'id, customers(*)' }));
  assert.equal(
    q.text,
    `select t0."id", (select row_to_json(t1) from "customers" t1 where t1."id" = t0."customer_id") as "customers" from "jobs" t0`,
  );
});

test('one-to-many embed is a coalesced json_agg', () => {
  const q = c({ table: 'customers', action: 'select', select: 'name, jobs(id, status), jobs(*)' });
  assert.equal(
    q.text,
    `select t0."name", coalesce((select json_agg(json_build_object('id', t1."id", 'status', t1."status")) from "jobs" t1 where t1."customer_id" = t0."id"), '[]'::json) as "jobs", ` +
      `coalesce((select json_agg(row_to_json(t2)) from "jobs" t2 where t2."customer_id" = t0."id"), '[]'::json) as "jobs" from "customers" t0`,
  );
});

test('order and limit', () => {
  const q = c(
    sel({
      order: [
        { col: 'status', ascending: true },
        { col: 'price', ascending: false },
      ],
      limit: 10,
      filters: [{ col: 'status', op: 'eq', value: 'x' }],
    }),
  );
  assert.equal(
    q.text,
    'select t0.* from "jobs" t0 where t0."status" = $1 order by t0."status" asc, t0."price" desc limit $2',
  );
  assert.deepEqual(q.values, ['x', 10]);
});

test('single without limit adds limit 2; with limit keeps it', () => {
  assert.equal(c(sel({ single: 'one' })).text, 'select t0.* from "jobs" t0 limit 2');
  assert.equal(c(sel({ single: 'maybe', limit: 1 })).text, 'select t0.* from "jobs" t0 limit $1');
});

test('count exact with head', () => {
  const q = c(sel({ count: 'exact', head: true, filters: [{ col: 'status', op: 'eq', value: 'd' }] }));
  assert.deepEqual(q, {
    text: 'select count(*)::int as count from "jobs" t0 where t0."status" = $1',
    values: ['d'],
    shape: 'count',
  });
});

test('count without head is unsupported', () => {
  rejects(sel({ count: 'exact' }), 400, 'UNSUPPORTED');
});

test('insert single row', () => {
  const q = c({ table: 'customers', action: 'insert', values: { name: 'A', phone: '1' }, returning: '*' });
  assert.deepEqual(q, {
    text: 'insert into "customers" ("name", "phone") values ($1, $2) returning *',
    values: ['A', '1'],
    shape: 'rows',
  });
});

test('insert multiple rows uses union of keys and default', () => {
  const q = c({ table: 'customers', action: 'insert', values: [{ name: 'A' }, { phone: '2', name: 'B' }, { phone: '3' }] });
  assert.equal(
    q.text,
    'insert into "customers" ("name", "phone") values ($1, default), ($2, $3), (default, $4)',
  );
  assert.deepEqual(q.values, ['A', 'B', '2', '3']);
});

test('insert empty object uses default values; returning columns', () => {
  assert.equal(
    c({ table: 'customers', action: 'insert', values: {}, returning: 'id, name' }).text,
    'insert into "customers" default values returning "id", "name"',
  );
  assert.equal(c({ table: 'customers', action: 'insert', values: [{}] }).text, 'insert into "customers" default values');
});

test('non-json columns get values unchanged; text[] keeps the raw JS array', () => {
  const obj = { a: 1 };
  assert.deepEqual(c({ table: 'jobs', action: 'insert', values: { notes: obj } }).values, [obj]);
  const tags = ['vip', 'weekly'];
  const q = c({ table: 'customers', action: 'insert', values: { tags } });
  assert.equal(q.values[0], tags);
  assert.deepEqual(
    c({ table: 'customers', action: 'update', values: { tags }, filters: [{ col: 'id', op: 'eq', value: 'x' }] }).values,
    [tags, 'x'],
  );
});

test('json/jsonb columns get JSON text in insert, update and filters; null stays null', () => {
  const ins = c({ table: 'quotes', action: 'insert', values: { items: [{ a: 1 }] } });
  assert.equal(ins.text, 'insert into "quotes" ("items") values ($1)');
  assert.deepEqual(ins.values, ['[{"a":1}]']);
  assert.equal(typeof ins.values[0], 'string');

  const multi = c({ table: 'quotes', action: 'insert', values: [{ items: [], discounts: null }, { items: 'x', id: 'q' }] });
  assert.deepEqual(multi.values, ['[]', null, '"x"', 'q']);

  const upd = c({ table: 'quotes', action: 'update', values: { discounts: { pct: 10 }, items: null }, filters: [{ col: 'id', op: 'eq', value: 'q' }] });
  assert.deepEqual(upd.values, ['{"pct":10}', null, 'q']);

  const f = c({
    table: 'quotes',
    action: 'select',
    filters: [
      { col: 'items', op: 'eq', value: 'x' },
      { col: 'discounts', op: 'in', value: [1, 'y'] },
      { col: 'id', op: 'eq', value: 'q' },
    ],
  });
  assert.deepEqual(f.values, ['"x"', ['1', '"y"'], 'q']);
});

test('bad insert values', () => {
  for (const values of [[], [1], 'x', null, undefined, [{ name: 'a' }, null], [['a']]]) {
    rejects({ table: 'customers', action: 'insert', values }, 400, 'BAD_VALUES');
  }
});

test('update', () => {
  const q = c({
    table: 'jobs',
    action: 'update',
    values: { status: 'done', price: 5 },
    filters: [{ col: 'id', op: 'eq', value: 'x' }],
    returning: 'id',
  });
  assert.deepEqual(q, {
    text: 'update "jobs" t0 set "status" = $1, "price" = $2 where t0."id" = $3 returning "id"',
    values: ['done', 5, 'x'],
    shape: 'rows',
  });
});

test('bad update values', () => {
  for (const values of [{}, [{ status: 'a' }], null, 'x']) {
    rejects({ table: 'jobs', action: 'update', values, filters: [{ col: 'id', op: 'eq', value: 1 }] }, 400, 'BAD_VALUES');
  }
});

test('delete', () => {
  const q = c({ table: 'jobs', action: 'delete', filters: [{ col: 'id', op: 'in', value: ['a'] }] });
  assert.deepEqual(q, { text: 'delete from "jobs" t0 where t0."id" = any($1)', values: [['a']], shape: 'rows' });
});

test('update and delete without filters are rejected', () => {
  rejects({ table: 'jobs', action: 'update', values: { status: 'x' } }, 400, 'MISSING_FILTER');
  rejects({ table: 'jobs', action: 'update', values: { status: 'x' }, filters: [] }, 400, 'MISSING_FILTER');
  rejects({ table: 'jobs', action: 'delete' }, 400, 'MISSING_FILTER');
  rejects({ table: 'jobs', action: 'delete', filters: [] }, 400, 'MISSING_FILTER');
});

test('delete is limited to rows named by primary key (id eq or in)', () => {
  // no filter at all
  rejects({ table: 'jobs', action: 'delete' }, 400, 'MISSING_FILTER');
  rejects({ table: 'jobs', action: 'delete', filters: [] }, 400, 'MISSING_FILTER');
  // filters that match every row, or many rows, but name no id
  const unsafe: unknown[][] = [
    [{ col: 'notes', op: 'ilike', value: '%' }],
    [{ col: 'notes', op: 'like', value: '%' }],
    [{ col: 'status', op: 'neq', value: 'zzz' }],
    [{ col: 'notes', op: 'is', value: false }],
    [{ not: { col: 'status', op: 'eq', value: 'zzz' } }],
    [{ or: [{ col: 'id', op: 'eq', value: 'a' }, { col: 'notes', op: 'ilike', value: '%' }] }],
    [{ not: { col: 'id', op: 'eq', value: 'a' } }],
    [{ col: 'id', op: 'neq', value: 'a' }],
    [{ col: 'id', op: 'gte', value: '0' }],
    [{ col: 'id', op: 'like', value: '%' }],
    [{ col: 'customer_id', op: 'eq', value: 'c' }],
    // an id-looking filter that also carries not/or is compiled as the not/or, so it must not count
    [{ col: 'id', op: 'eq', value: 'a', not: { col: 'status', op: 'eq', value: 'zzz' } }],
    [{ col: 'id', op: 'in', value: ['a'], or: [{ col: 'notes', op: 'ilike', value: '%' }] }],
  ];
  for (const filters of unsafe) rejects({ table: 'jobs', action: 'delete', filters }, 400, 'DELETE_NEEDS_ID');
});

test('delete by id still compiles, extra filters may only narrow it', () => {
  const eq = c({ table: 'jobs', action: 'delete', filters: [{ col: 'id', op: 'eq', value: 'a' }] });
  assert.equal(eq.text, 'delete from "jobs" t0 where t0."id" = $1');
  const narrowed = c({
    table: 'jobs',
    action: 'delete',
    filters: [{ col: 'status', op: 'eq', value: 'scheduled' }, { col: 'id', op: 'in', value: ['a', 'b'] }],
  });
  assert.equal(narrowed.text, 'delete from "jobs" t0 where t0."status" = $1 and t0."id" = any($2)');
});

test('delete by id list is capped', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => 'id' + i);
  assert.doesNotThrow(() => c({ table: 'jobs', action: 'delete', filters: [{ col: 'id', op: 'in', value: ids(100) }] }));
  rejects({ table: 'jobs', action: 'delete', filters: [{ col: 'id', op: 'in', value: ids(101) }] }, 400, 'DELETE_TOO_MANY');
});

// alc-qts: an update names its rows by id, or matches an allow-listed bulk shape.
test('update without an id filter is refused unless it is an allow-listed bulk update', () => {
  const unsafe: unknown[][] = [
    [{ col: 'notes', op: 'like', value: '%' }],
    [{ col: 'deleted_at', op: 'is', value: null }],
    [{ col: 'id', op: 'neq', value: 'a' }],
    [{ col: 'id', op: 'gte', value: '0' }],
    [{ col: 'id', op: 'is', value: null }],
    [{ not: { col: 'id', op: 'eq', value: 'a' } }],
    [{ or: [{ col: 'id', op: 'eq', value: 'a' }, { col: 'notes', op: 'like', value: '%' }] }],
    [{ col: 'customer_id', op: 'eq', value: 'c' }],
    [{ col: 'id', op: 'eq', value: 'a', not: { col: 'notes', op: 'is', value: null } }],
    [{ col: 'id', op: 'in', value: ['a'], or: [{ col: 'notes', op: 'like', value: '%' }] }],
  ];
  for (const table of ['invoices', 'customers', 'jobs']) {
    const values = table === 'customers' ? { name: 'x' } : { deleted_at: '2026-12-02T00:00:00Z' };
    for (const filters of unsafe) {
      if (table === 'customers' && JSON.stringify(filters).match(/notes|deleted_at|customer_id/)) continue;
      rejects({ table, action: 'update', values, filters }, 400, 'UPDATE_NEEDS_ID');
    }
  }
});

test('update by id compiles unchanged; id in is capped', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => 'id' + i);
  const eq = c({ table: 'invoices', action: 'update', values: { notes: 'n' }, filters: [{ col: 'id', op: 'eq', value: 'a' }] });
  assert.deepEqual(eq, { text: 'update "invoices" t0 set "notes" = $1 where t0."id" = $2', values: ['n', 'a'], shape: 'rows' });
  assert.doesNotThrow(() => c({ table: 'jobs', action: 'update', values: { notes: 'n' }, filters: [{ col: 'id', op: 'in', value: ids(100) }] }));
  rejects({ table: 'jobs', action: 'update', values: { notes: 'n' }, filters: [{ col: 'id', op: 'in', value: ids(101) }] }, 400, 'UPDATE_TOO_MANY');
});

test('allow-listed bulk update compiles to one capped statement', () => {
  const q = c({
    table: 'jobs',
    action: 'update',
    values: { status: 'cancelled', notes: 'Skipped: rain' },
    filters: [
      { col: 'recurring_schedule_id', op: 'eq', value: 's1' },
      { col: 'scheduled_date', op: 'eq', value: '2026-12-09' },
      { col: 'status', op: 'eq', value: 'scheduled' },
    ],
  });
  const where = 't0."recurring_schedule_id" = $3 and t0."scheduled_date" = $4 and t0."status" = $5';
  assert.deepEqual(q, {
    text:
      `with "cap" as (select count(*)::int as n from (select 1 from "jobs" t0 where ${where} limit 101) s), ` +
      `"m" as (update "jobs" t0 set "status" = $1, "notes" = $2 where ${where} and (select n from "cap") <= 100 returning 1) ` +
      'select (select n from "cap") as n',
    values: ['cancelled', 'Skipped: rain', 's1', '2026-12-09', 'scheduled'],
    shape: 'bulk',
    maxRows: 100,
  });
});

test('bulk updates take no returning or single', () => {
  const filters = [
    { col: 'recurring_schedule_id', op: 'eq', value: 's1' },
    { col: 'status', op: 'eq', value: 'scheduled' },
  ];
  rejects({ table: 'jobs', action: 'update', values: { status: 'cancelled' }, filters, returning: 'id' }, 400, 'UNSUPPORTED');
  rejects({ table: 'jobs', action: 'update', values: { status: 'cancelled' }, filters, single: 'one' }, 400, 'UNSUPPORTED');
});

const EMBED_CUSTOMER = `(select json_build_object('name', t1."name") from "customers" t1 where t1."id" = m."customer_id") as "customers"`;

test('insert with returning embeds wraps the insert in a CTE', () => {
  const q = c({ table: 'jobs', action: 'insert', values: { customer_id: 'c', status: 'open' }, returning: '*, customers(name)', single: 'one' });
  assert.deepEqual(q, {
    text: `with m as (insert into "jobs" ("customer_id", "status") values ($1, $2) returning *) select m.*, ${EMBED_CUSTOMER} from m`,
    values: ['c', 'open'],
    shape: 'rows',
  });
  assert.equal(
    c({ table: 'jobs', action: 'insert', values: {}, returning: '*, customers(name)' }).text,
    `with m as (insert into "jobs" default values returning *) select m.*, ${EMBED_CUSTOMER} from m`,
  );
});

test('update with returning embeds keeps param numbering', () => {
  const q = c({
    table: 'jobs',
    action: 'update',
    values: { status: 'done' },
    filters: [{ col: 'id', op: 'eq', value: 'x' }],
    returning: '*, customers(name)',
  });
  assert.deepEqual(q, {
    text: `with m as (update "jobs" t0 set "status" = $1 where t0."id" = $2 returning *) select m.*, ${EMBED_CUSTOMER} from m`,
    values: ['done', 'x'],
    shape: 'rows',
  });
});

test('delete with returning embeds; listed columns and many-embeds correlate to m', () => {
  const q = c({ table: 'jobs', action: 'delete', filters: [{ col: 'id', op: 'eq', value: 1 }], returning: '*, customers(name)' });
  assert.deepEqual(q, {
    text: `with m as (delete from "jobs" t0 where t0."id" = $1 returning *) select m.*, ${EMBED_CUSTOMER} from m`,
    values: [1],
    shape: 'rows',
  });
  assert.equal(
    c({ table: 'equipment', action: 'delete', filters: [{ col: 'id', op: 'eq', value: 'c' }], returning: 'id, maintenance_log(*)' }).text,
    'with m as (delete from "equipment" t0 where t0."id" = $1 returning *) select m."id", ' +
      `coalesce((select json_agg(row_to_json(t1)) from "maintenance_log" t1 where t1."equipment_id" = m."id"), '[]'::json) as "maintenance_log" from m`,
  );
  rejects({ table: 'jobs', action: 'delete', filters: [{ col: 'id', op: 'eq', value: 1 }], returning: 'id, customers(secret)' }, 400, 'UNKNOWN_COLUMN');
  rejects({ table: 'jobs', action: 'delete', filters: [{ col: 'id', op: 'eq', value: 1 }], returning: 'id, nope(id)' }, 400, 'UNKNOWN_RELATION');
});

test('select is ignored on mutations; empty filters/order and head:false are tolerated', () => {
  const q = c({ table: 'customers', action: 'insert', values: { name: 'a' }, select: 'nope(x)', filters: [], order: [], head: false });
  assert.equal(q.text, 'insert into "customers" ("name") values ($1)');
});

test('select-only options are unsupported on mutations', () => {
  const m = { table: 'jobs', action: 'delete', filters: [{ col: 'id', op: 'eq', value: 1 }] };
  for (const extra of [{ limit: 1 }, { order: [{ col: 'id', ascending: true }] }, { count: 'exact' }, { head: true }, { single: 'one' }]) {
    rejects({ ...m, ...extra }, 400, 'UNSUPPORTED');
  }
  rejects({ table: 'customers', action: 'insert', values: { name: 'a' }, filters: [{ col: 'id', op: 'eq', value: 1 }] }, 400, 'UNSUPPORTED');
  rejects({ table: 'jobs', action: 'select', returning: '*' }, 400, 'UNSUPPORTED');
});

test('unknown tables, including prototype keys and auth tables', () => {
  for (const table of ['app_users', 'sessions', 'nope', 'constructor', '__proto__', 'toString', 'Jobs', 'jobs"']) {
    rejects({ table, action: 'select' }, 400, 'UNKNOWN_TABLE');
  }
});

test('unknown columns everywhere', () => {
  rejects(sel({ select: 'id, secret' }), 400, 'UNKNOWN_COLUMN');
  rejects(sel({ select: '*, customers(secret)' }), 400, 'UNKNOWN_COLUMN');
  rejects(sel({ filters: [{ col: 'secret', op: 'eq', value: 1 }] }), 400, 'UNKNOWN_COLUMN');
  rejects(sel({ filters: [{ col: 'id"; drop table jobs; --', op: 'eq', value: 1 }] }), 400, 'UNKNOWN_COLUMN');
  rejects(sel({ filters: [{ or: [{ col: 'secret', op: 'eq', value: 1 }] }] }), 400, 'UNKNOWN_COLUMN');
  rejects(sel({ order: [{ col: 'secret', ascending: true }] }), 400, 'UNKNOWN_COLUMN');
  rejects({ table: 'jobs', action: 'insert', values: { secret: 1 } }, 400, 'UNKNOWN_COLUMN');
  rejects({ table: 'jobs', action: 'insert', values: { 'status" = 1; --': 1 } }, 400, 'UNKNOWN_COLUMN');
  rejects({ table: 'jobs', action: 'update', values: { constructor: 1 }, filters: [{ col: 'id', op: 'eq', value: 1 }] }, 400, 'UNKNOWN_COLUMN');
  rejects({ table: 'jobs', action: 'insert', values: { status: 'a' }, returning: 'secret' }, 400, 'UNKNOWN_COLUMN');
});

test('unknown relations, including prototype keys', () => {
  for (const rel of ['equipment', 'constructor', '__proto__', 'nope']) {
    rejects(sel({ select: `*, ${rel}(id)` }), 400, 'UNKNOWN_RELATION');
  }
});

test('bad filters', () => {
  const bad: unknown[] = [
    { col: 'status', op: 'regex', value: 'x' },
    { col: 'status', op: 'eq' },
    { col: 'status', op: 'eq', value: null },
    { col: 'status', op: 'eq', value: { a: 1 } },
    { col: 'status', op: 'is', value: 'null' },
    { col: 'status', op: 'in', value: 'a' },
    { col: 'status', op: 'in', value: [{}] },
    { or: [] },
    { or: 'x' },
    { not: null },
    { col: 1, op: 'eq', value: 1 },
    null,
    'status=eq.x',
  ];
  for (const f of bad) rejects(sel({ filters: [f] }), 400, 'BAD_FILTER');
  rejects(sel({ filters: 'x' }), 400, 'BAD_FILTER');
  let deep: unknown = { col: 'status', op: 'eq', value: 'x' };
  for (let i = 0; i < 100; i++) deep = { not: deep };
  rejects(sel({ filters: [deep] }), 400, 'BAD_FILTER');
});

test('bad limits', () => {
  for (const limit of [0, 1001, 1.5, -1, '10', null]) rejects(sel({ limit }), 400, 'BAD_LIMIT');
  assert.equal(c(sel({ limit: 1000 })).values[0], 1000);
});

test('bad requests', () => {
  rejects({ table: 'jobs', action: 'upsert' }, 400, 'BAD_REQUEST');
  rejects({ table: 1, action: 'select' }, 400, 'BAD_REQUEST');
  rejects(sel({ select: 5 }), 400, 'BAD_REQUEST');
  rejects(sel({ order: [{ col: 'id', ascending: 'yes' }] }), 400, 'BAD_REQUEST');
  rejects(sel({ select: 'a(' }), 400, 'BAD_SELECT');
});

test('insert with onConflict ignore adds on conflict do nothing before returning', () => {
  const q = c({ table: 'customers', action: 'insert', values: [{ name: 'A' }, { name: 'B' }], onConflict: 'ignore', returning: 'id' });
  assert.equal(q.text, 'insert into "customers" ("name") values ($1), ($2) on conflict do nothing returning "id"');
  assert.deepEqual(q.values, ['A', 'B']);
  const embed = c({ table: 'jobs', action: 'insert', values: { notes: 'x' }, onConflict: 'ignore', returning: '*, customers(name)' });
  assert.match(embed.text, /^with m as \(insert into "jobs" \("notes"\) values \(\$1\) on conflict do nothing returning \*\) select /);
});

test('onConflict is only for inserts, and only the value ignore', () => {
  assert.throws(() => c({ table: 'jobs', action: 'update', values: { notes: 'x' }, filters: [{ col: 'id', op: 'eq', value: '1' }], onConflict: 'ignore' }), /onConflict/);
  assert.throws(() => c({ table: 'jobs', action: 'select', onConflict: 'ignore' }), /onConflict/);
  assert.throws(() => c({ table: 'jobs', action: 'insert', values: { notes: 'x' }, onConflict: 'update' }), /onConflict/);
  // absent behaves as before
  assert.equal(c({ table: 'jobs', action: 'insert', values: { notes: 'x' }, onConflict: undefined }).text, 'insert into "jobs" ("notes") values ($1)');
});

test('a delete on customers is refused outright, even by id (alc-qbw)', () => {
  for (const filters of [[{ col: 'id', op: 'eq', value: 'c' }], [{ col: 'id', op: 'in', value: ['c'] }]]) {
    rejects({ table: 'customers', action: 'delete', filters }, 400, 'DELETE_NOT_ALLOWED');
  }
});
