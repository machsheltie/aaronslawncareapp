import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from './helpers.ts';
import { importDump, parseCopyBlocks } from '../src/importDump.ts';

const C1 = '11111111-1111-1111-1111-111111111111';
const C2 = '22222222-2222-2222-2222-222222222222';
const S1 = '33333333-3333-3333-3333-333333333333';
const J1 = '44444444-4444-4444-4444-444444444444';
const HASH = '$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';

function row(...cells: (string | null)[]): string {
  return cells.map((c) => (c === null ? '\\N' : c)).join('\t');
}

const AUTH_HEADER =
  'COPY auth.users (id, email, encrypted_password, created_at, deleted_at, email_confirmed_at, banned_until, is_anonymous, is_sso_user) FROM stdin;';
const T = '2026-01-01 00:00:00+00';

function fixture(opts: { location?: string | null } = {}): string {
  const cust = 'COPY public.customers (id, name, phone, property_address, notes, tags, property_location) FROM stdin;';
  const lines = [
    '-- fabricated dump',
    'SET statement_timeout = 0;',
    cust,
    row(C1, 'Ann Test', '555-0001', '1 Elm St', 'a\\tb\\\\nc', '{a,b}', opts.location ?? null),
    row(C2, 'Bob Test', '555-0002', '2 Oak St', null, null, null),
    '\\.',
    '',
    'COPY tiger.jobs (id, customer_id) FROM stdin;',
    row('x', 'y'),
    '\\.',
    '',
    'COPY public.recurring_schedules (id, customer_id, service_type, frequency, start_date) FROM stdin;',
    row(S1, C1, 'mowing', 'weekly', '2026-04-01'),
    '\\.',
    '',
    'COPY public.jobs (id, customer_id, service_type, scheduled_date, recurring_schedule_id) FROM stdin;',
    row(J1, C1, 'mowing', '2026-04-08', S1),
    '\\.',
    '',
    'COPY public.quotes (customer_name, quote_number, items) FROM stdin;',
    row('Ann Test', 'Q-1', '[{"d":"x","n":1}]'),
    '\\.',
    '',
    AUTH_HEADER,
    row('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Aaron@Example.com', HASH, T, null, T, null, 'f', 'f'),
    row('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'gone@example.com', HASH, T, '2026-02-01 00:00:00+00', T, null, 'f', 'f'),
    '\\.',
    '',
    'COPY auth.audit_log_entries (id) FROM stdin;',
    row('z'),
    '\\.',
    '',
  ];
  return lines.join('\n');
}

test('parseCopyBlocks decodes COPY text escapes and nulls', () => {
  const sql = [
    'COPY public.customers (id, notes) FROM stdin;',
    'x\ta\\tb\\\\nc\\nd\\re\\bf\\fg\\vh',
    'y\t\\N',
    '\\.',
    '',
  ].join('\n');
  const block = parseCopyBlocks(sql).get('public.customers')!;
  assert.deepEqual(block.columns, ['id', 'notes']);
  assert.deepEqual(block.rows, [
    ['x', 'a\tb\\nc\nd\re\bf\fg\vh'],
    ['y', null],
  ]);
});

test('parseCopyBlocks ignores blocks other than public.* and auth.users', () => {
  const blocks = parseCopyBlocks(fixture());
  assert.deepEqual([...blocks.keys()].sort(), [
    'auth.users',
    'public.customers',
    'public.jobs',
    'public.quotes',
    'public.recurring_schedules',
  ]);
});

test('importDump loads business rows and auth users', async () => {
  const db = await createTestDb({ business: true });
  try {
    const { counts, users: report } = await importDump(db, fixture(), { replace: false });
    assert.deepEqual(counts, { customers: 2, recurring_schedules: 1, jobs: 1, quotes: 1, app_users: 1 });
    assert.deepEqual(report.imported, ['aaron@example.com']);
    assert.deepEqual(report.skipped, [{ email: 'gone@example.com', reason: 'deleted' }]);
    const users = await db.query<{ email: string; password_hash: string }>('select email, password_hash from app_users');
    assert.equal(users.rows.length, 1);
    assert.equal(users.rows[0].password_hash, HASH);
    assert.equal(users.rows[0].email, 'aaron@example.com');
    const c = await db.query<{ tags: string[]; notes: string }>('select tags, notes from customers where id = $1', [C1]);
    assert.deepEqual(c.rows[0].tags, ['a', 'b']);
    assert.equal(c.rows[0].notes, 'a\tb\\nc');
    const q = await db.query<{ items: unknown }>('select items from quotes');
    assert.ok(Array.isArray(q.rows[0].items));
  } finally {
    await db.close();
  }
});

test('importDump refuses a non-empty database without replace', async () => {
  const db = await createTestDb({ business: true });
  try {
    await importDump(db, fixture(), { replace: false });
    await assert.rejects(importDump(db, fixture(), { replace: false }), /not empty/);
  } finally {
    await db.close();
  }
});

test('importDump replace reloads business tables and keeps existing users', async () => {
  const db = await createTestDb({ business: true });
  try {
    await importDump(db, fixture(), { replace: false });
    const { counts } = await importDump(db, fixture(), { replace: true });
    assert.deepEqual(counts, { customers: 2, recurring_schedules: 1, jobs: 1, quotes: 1, app_users: 0 });
    const n = await db.query<{ n: number }>('select count(*)::int as n from customers');
    assert.equal(n.rows[0].n, 2);
    const u = await db.query<{ n: number }>('select count(*)::int as n from app_users');
    assert.equal(u.rows[0].n, 1);
  } finally {
    await db.close();
  }
});

test('importDump rejects a customer with a property_location rather than dropping it', async () => {
  const db = await createTestDb({ business: true });
  try {
    await assert.rejects(importDump(db, fixture({ location: '0101000020E6100000' }), { replace: false }), /property_location/);
    const n = await db.query<{ n: number }>('select count(*)::int as n from customers');
    assert.equal(n.rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test('importDump rejects a public table it has no home for', async () => {
  const db = await createTestDb({ business: true });
  try {
    const sql = 'COPY public.mystery (id) FROM stdin;\n1\n\\.\n';
    await assert.rejects(importDump(db, sql, { replace: false }), /public\.mystery/);
  } finally {
    await db.close();
  }
});

test('importDump imports only confirmed, active, non-anonymous logins and reports the rest', async () => {
  const db = await createTestDb({ business: true });
  try {
    const sql = [
      AUTH_HEADER,
      row('a0000000-0000-0000-0000-000000000001', 'ok@example.com', HASH, T, null, T, null, 'f', 'f'),
      row('a0000000-0000-0000-0000-000000000002', 'unconfirmed@example.com', HASH, T, null, null, null, 'f', 'f'),
      row('a0000000-0000-0000-0000-000000000003', 'banned@example.com', HASH, T, null, T, '2999-01-01 00:00:00+00', 'f', 'f'),
      row('a0000000-0000-0000-0000-000000000004', 'anon@example.com', HASH, T, null, T, null, 't', 'f'),
      row('a0000000-0000-0000-0000-000000000005', 'sso@example.com', HASH, T, null, T, null, 'f', 't'),
      row('a0000000-0000-0000-0000-000000000006', 'oldban@example.com', HASH, T, null, T, '2020-01-01 00:00:00+00', 'f', 'f'),
      '\\.',
      '',
    ].join('\n');
    const { counts, users } = await importDump(db, sql, { replace: false });
    assert.deepEqual(counts, { app_users: 2 });
    assert.deepEqual(users.imported, ['ok@example.com', 'oldban@example.com']);
    assert.deepEqual(users.skipped, [
      { email: 'unconfirmed@example.com', reason: 'email not confirmed' },
      { email: 'banned@example.com', reason: 'banned' },
      { email: 'anon@example.com', reason: 'anonymous' },
      { email: 'sso@example.com', reason: 'sso user' },
    ]);
  } finally {
    await db.close();
  }
});

test('importDump insert failures name the table and SQLSTATE but not the offending value', async () => {
  const db = await createTestDb({ business: true });
  try {
    const bad = 'not-a-uuid-SECRET-VALUE';
    const sql = [
      'COPY public.jobs (id, customer_id, service_type, scheduled_date) FROM stdin;',
      row(bad, C1, 'mowing', '2026-04-08'),
      '\\.',
      '',
    ].join('\n');
    await assert.rejects(importDump(db, sql, { replace: false }), (err: Error) => {
      assert.match(err.message, /public\.jobs/);
      assert.match(err.message, /22P02/);
      assert.ok(!err.message.includes(bad));
      assert.ok(err.cause instanceof Error);
      return true;
    });
  } finally {
    await db.close();
  }
});

test('importDump archives customers that were soft-deleted, and pauses their schedules', async () => {
  const db = await createTestDb({ business: true });
  try {
    const sql = [
      'COPY public.customers (id, name, phone, property_address, deleted_at) FROM stdin;',
      row(C1, 'Ann Test', '555-0001', '1 Elm St', '2026-02-01 00:00:00+00'),
      row(C2, 'Bob Test', '555-0002', '2 Oak St', null),
      '\\.',
      '',
      'COPY public.recurring_schedules (id, customer_id, service_type, frequency, start_date) FROM stdin;',
      row(S1, C1, 'mowing', 'weekly', '2026-04-01'),
      '\\.',
      '',
    ].join('\n');
    await importDump(db, sql, { replace: true });
    const r = await db.query<{ name: string; archived_at: string | null; deleted_at: string | null }>(
      'select name, archived_at, deleted_at from customers order by name',
    );
    assert.ok(r.rows[0].archived_at, 'soft-deleted customer is archived');
    assert.equal(new Date(r.rows[0].archived_at!).getTime(), new Date(r.rows[0].deleted_at!).getTime());
    assert.equal(r.rows[1].archived_at, null);
    const s = await db.query<{ is_active: boolean }>('select is_active from recurring_schedules where id = $1', [S1]);
    assert.equal(s.rows[0].is_active, false);
  } finally {
    await db.close();
  }
});
