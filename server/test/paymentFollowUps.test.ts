// alc-dfl: payment follow-ups after alc-a3h.
//   1. /api/query cannot set an invoice's payment columns; only the payment routes change them.
//   2. An underpaid invoice (Stripe collected less than the total) can record the rest in cash.
//   3. 'Refund recorded' clears the paid-twice flag and keeps a note.
//   4. An in-app payment intent voids the open texted Stripe invoice first.
// Stripe is a local fake (StripeLike); only its webhook signing is the real, offline implementation.
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Stripe from 'stripe';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { getSessionUser } from '../src/auth/sessions.ts';
import { registerAuthRoutes } from '../src/auth/routes.ts';
import { registerQueryRoutes } from '../src/query/routes.ts';
import { QUERYABLE_TABLES, loadSchema } from '../src/query/schema.ts';
import { registerStripeRoutes, type StripeLike } from '../src/stripe/routes.ts';
import { createTestDb } from './helpers.ts';

const ORIGIN = 'https://app.example';
const PASSWORD = 'correct horse battery';
const EMAIL = 'aaron@example.com';
const WEBHOOK_SECRET = 'whsec_test_secret';
// 10 am in Louisville on 2026-12-02.
const NOW = new Date('2026-12-02T15:00:00Z');
const TODAY = '2026-12-02';

const servers: http.Server[] = [];
const dbs: { close(): Promise<void> }[] = [];

after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((res) => s.close(res));
  }
  for (const d of dbs) await d.close();
});

type Call = { method: string; args: unknown[] };

function fakeStripe() {
  const calls: Call[] = [];
  // Stripe invoices by id, as Stripe sees them.
  const invoices = new Map<string, { status: string }>();
  const state = { voidError: null as unknown, retrieveError: null as unknown };
  const rec = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const missing = (id: string) => Object.assign(new Error(`No such invoice: '${id}'`), { code: 'resource_missing' });
  const unused = (name: string) => async () => {
    throw new Error(`${name} is not used by these tests`);
  };
  const real = new Stripe('sk_test_offline');
  const stripe: StripeLike = {
    paymentIntents: {
      async create(params) {
        rec('paymentIntents.create', params);
        return { id: 'pi_app', status: 'requires_payment_method', client_secret: 'pi_app_secret' };
      },
      async retrieve(id) {
        rec('paymentIntents.retrieve', id);
        return { status: 'requires_payment_method', payment_method_types: ['card'] };
      },
      async cancel(id) {
        rec('paymentIntents.cancel', id);
        return {};
      },
    },
    customers: { create: unused('customers.create'), retrieve: unused('customers.retrieve'), update: unused('customers.update') },
    invoices: {
      create: unused('invoices.create'),
      finalizeInvoice: unused('invoices.finalizeInvoice'),
      async retrieve(id) {
        rec('invoices.retrieve', id);
        if (state.retrieveError) throw state.retrieveError;
        const inv = invoices.get(id);
        if (!inv) throw missing(id);
        return { id, status: inv.status };
      },
      async voidInvoice(id) {
        rec('invoices.voidInvoice', id);
        if (state.voidError) throw state.voidError;
        invoices.get(id)!.status = 'void';
        return { id, status: 'void' };
      },
      async del(id) {
        rec('invoices.del', id);
        const inv = invoices.get(id);
        if (inv?.status !== 'draft') throw Object.assign(new Error('You can only delete draft invoices.'), { code: 'invoice_unexpected_state' });
        invoices.delete(id);
        return {};
      },
    },
    invoiceItems: { create: unused('invoiceItems.create') },
    webhooks: real.webhooks,
  };
  const find = (method: string) => calls.filter((c) => c.method === method);
  return { stripe, calls, state, invoices, find };
}

async function setup(opts: { stripe?: boolean } = {}) {
  const fake = fakeStripe();
  const config: Config = {
    databaseUrl: 'x',
    appOrigin: ORIGIN,
    port: 0,
    cookieSecure: true,
    netlifyProxySecret: null,
    storage: null,
    photoLinkSecret: null,
    stripe: opts.stripe === false ? null : { secretKey: 'sk_test_x', webhookSecret: WEBHOOK_SECRET },
  };
  const db = await createTestDb({ business: true });
  dbs.push(db);
  await db.query('insert into app_users (email, password_hash) values ($1, $2)', [EMAIL, await hashPassword(PASSWORD)]);
  const schema = await loadSchema(db, QUERYABLE_TABLES);
  const server = http.createServer(
    createApp({
      db,
      config,
      resolveUser: (token) => getSessionUser(db, token, new Date()),
      routes: (r) => {
        registerAuthRoutes(r, { db, config });
        registerQueryRoutes(r, { db, schema });
        registerStripeRoutes(r, { db, config, stripe: opts.stripe === false ? null : fake.stripe, publicOrigin: ORIGIN, now: () => NOW });
      },
    }),
  );
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];

  const post = async (path: string, body: unknown, auth = true) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, ...(auth ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };
  const signedWebhook = async (event: unknown) => {
    const payload = JSON.stringify(event);
    const res = await fetch(base + '/api/stripe/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': Stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }),
      },
      body: payload,
    });
    assert.equal(res.status, 200);
  };
  return {
    db,
    fake,
    signedWebhook,
    post,
    query: (body: unknown) => post('/api/query', body),
    recordPayment: (body: unknown) => post('/api/stripe/record-payment', body),
    recordRefund: (body: unknown, auth = true) => post('/api/stripe/record-refund', body, auth),
    payIntent: (body: unknown) => post('/api/stripe/create-payment-intent', body),
  };
}

type TestDb = Awaited<ReturnType<typeof setup>>['db'];

async function insertInvoice(
  db: TestDb,
  extra: { total?: number; payment_status?: string; stripe_invoice_id?: string | null } = {},
): Promise<string> {
  const { rows: c } = await db.query<{ id: string }>(
    `insert into customers (name, phone, property_address) values ('Jane Doe', '502-555-0100', '1 Main St') returning id`,
  );
  const { rows } = await db.query<{ id: string }>(
    `insert into invoices (customer_id, invoice_number, due_date, subtotal, total, payment_status, stripe_invoice_id)
     values ($1, 'TEST-' || substr(md5(random()::text), 1, 6), '2026-12-07', $2, $2, $3, $4) returning id`,
    [c[0].id, extra.total ?? 80, extra.payment_status ?? 'unpaid', extra.stripe_invoice_id === undefined ? null : extra.stripe_invoice_id],
  );
  return rows[0].id;
}

async function setRow(db: TestDb, id: string, set: Record<string, unknown>) {
  const keys = Object.keys(set);
  await db.query(`update invoices set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [id, ...keys.map((k) => set[k])]);
}

async function invoiceRow(db: TestDb, id: string) {
  const { rows } = await db.query<Record<string, any>>('select * from invoices where id = $1', [id]);
  return rows[0];
}

const invoicePaidEvent = (appInvoiceId: string, stripeId: string, amountPaid: number) => ({
  id: 'evt_paid',
  object: 'event',
  type: 'invoice.paid',
  data: {
    object: {
      id: stripeId,
      object: 'invoice',
      metadata: { app_invoice_id: appInvoiceId },
      amount_paid: amountPaid,
      status_transitions: { paid_at: 1_764_547_200 },
    },
  },
});

const piSucceeded = (invoiceId: string, id: string, amount: number) => ({
  id: 'evt_pi',
  object: 'event',
  type: 'payment_intent.succeeded',
  data: { object: { id, object: 'payment_intent', amount, metadata: { invoiceId }, payment_method_types: ['card'] } },
});

// ---------- 1. /api/query cannot set payment columns ----------

// Every column only the payment routes and the webhook may write.
const SERVER_OWNED: Record<string, unknown> = {
  payment_status: 'paid',
  payment_method: 'cash',
  amount_paid: 80,
  paid_at: '2026-12-02T15:00:00Z',
  stripe_payment_intent_id: 'pi_x',
  stripe_payment_status: 'succeeded',
  stripe_invoice_id: null,
  stripe_invoice_url: null,
  payment_conflict: null,
  payment_conflict_note: 'cleared',
};

test('alc-dfl acceptance 1: a /api/query update setting payment_status, payment_method or amount_paid on an invoice is 400 and changes nothing', async () => {
  const { db, query } = await setup();
  const invoice = await insertInvoice(db, { stripe_invoice_id: 'in_texted' });
  const before = await invoiceRow(db, invoice);

  for (const values of [{ payment_status: 'paid' }, { payment_method: 'cash' }, { amount_paid: 80 }, { notes: 'paid at the door', payment_status: 'paid', payment_method: 'cash', amount_paid: 80 }]) {
    for (const filters of [[{ col: 'id', op: 'eq', value: invoice }], [{ col: 'id', op: 'in', value: [invoice] }]]) {
      const res = await query({ table: 'invoices', action: 'update', values, filters, returning: '*' });
      assert.equal(res.status, 400, JSON.stringify(values));
      assert.equal(res.json.error.code, 'COLUMN_NOT_WRITABLE');
      assert.match(res.json.error.message, /invoices\.(payment_status|payment_method|amount_paid)/);
    }
  }
  // A filter that names no id is refused too (the column check comes first).
  const bulk = await query({ table: 'invoices', action: 'update', values: { payment_status: 'paid' }, filters: [{ col: 'payment_status', op: 'eq', value: 'unpaid' }] });
  assert.equal(bulk.status, 400);
  assert.equal(bulk.json.error.code, 'COLUMN_NOT_WRITABLE');

  assert.deepEqual(await invoiceRow(db, invoice), before);
});

test('alc-dfl: every other server-owned payment column is refused through /api/query too; ordinary invoice fields still update', async () => {
  const { db, query } = await setup();
  const invoice = await insertInvoice(db, { stripe_invoice_id: 'in_texted' });
  const before = await invoiceRow(db, invoice);
  for (const [col, value] of Object.entries(SERVER_OWNED)) {
    const res = await query({ table: 'invoices', action: 'update', values: { [col]: value }, filters: [{ col: 'id', op: 'eq', value: invoice }] });
    assert.equal(res.status, 400, col);
    assert.equal(res.json.error.code, 'COLUMN_NOT_WRITABLE', col);
  }
  assert.deepEqual(await invoiceRow(db, invoice), before);

  // Notes and due date are not payment state: they still change by id.
  const ok = await query({
    table: 'invoices',
    action: 'update',
    values: { notes: 'gate code 1234', due_date: '2026-12-10' },
    filters: [{ col: 'id', op: 'eq', value: invoice }],
    returning: 'notes, due_date',
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.data, [{ notes: 'gate code 1234', due_date: '2026-12-10' }]);
  // Other tables keep their columns of the same name (only invoices are guarded).
  const job = await query({ table: 'jobs', action: 'update', values: { notes: 'x' }, filters: [{ col: 'id', op: 'eq', value: invoice }] });
  assert.equal(job.status, 200);
});

test('alc-dfl acceptance 1: the record-payment route still records the payment, voiding the texted Stripe invoice first', async () => {
  const { db, fake, query, recordPayment } = await setup();
  const invoice = await insertInvoice(db, { stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });

  const refused = await query({ table: 'invoices', action: 'update', values: { payment_status: 'paid' }, filters: [{ col: 'id', op: 'eq', value: invoice }] });
  assert.equal(refused.status, 400);

  const res = await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' });
  assert.equal(res.status, 200);
  assert.equal(res.json.stripe_invoice, 'voided');
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.payment_method, 'cash');
  assert.equal(row.amount_paid, 80);
  assert.equal(fake.invoices.get('in_texted')!.status, 'void');
});

// ---------- 2. underpaid: record the rest in cash ----------

test('alc-dfl: an underpaid Stripe payment is recorded in amount_paid (once, even when re-delivered); the invoice stays unpaid', async () => {
  const { db, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted', 7999));
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted', 7999));
  warned.mock.restore();
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'unpaid');
  assert.equal(row.payment_conflict, 'underpaid');
  assert.equal(row.amount_paid, 79.99);
  assert.equal(row.paid_at, null);
  assert.equal(row.payment_method, null);
});

test('alc-dfl acceptance 2: an underpaid invoice (texted Stripe invoice paid short) records the remaining balance as cash, becomes paid, and the amounts add up', async () => {
  const { db, fake, signedWebhook, recordPayment } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'paid' });
  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted', 5000));
  warned.mock.restore();
  assert.equal((await invoiceRow(db, invoice)).amount_paid, 50);

  const res = await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json, { success: true, invoiceId: invoice, stripe_invoice: 'paid' });

  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.payment_method, 'cash');
  assert.equal(row.paid_at.toISOString(), NOW.toISOString());
  // $50.00 from Stripe + $30.00 cash = the $80.00 total.
  assert.equal(row.amount_paid, 80);
  assert.equal(row.amount_paid, row.total);
  // Settled: the underpaid flag is cleared, and the note keeps both payments.
  assert.equal(row.payment_conflict, null);
  const lines = String(row.payment_conflict_note).split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /Stripe invoice in_texted paid \$50\.00, less than the \$80\.00 total/);
  assert.equal(lines[1], `${TODAY}: Remaining $30.00 paid by cash. With $50.00 paid through Stripe, the $80.00 total is paid.`);
  // The paid Stripe invoice is left alone: nothing to void.
  assert.equal(fake.find('invoices.voidInvoice').length, 0);

  // Recording again is refused: it is paid.
  assert.equal((await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' })).status, 400);
});

test('alc-dfl acceptance 2: underpaid by an in-app card payment, the rest is recorded by check and the open texted invoice is voided', async () => {
  const { db, fake, signedWebhook, recordPayment } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });
  await setRow(db, invoice, { stripe_payment_intent_id: 'pi_short' });
  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(piSucceeded(invoice, 'pi_short', 2550));
  warned.mock.restore();
  const flagged = await invoiceRow(db, invoice);
  assert.equal(flagged.payment_conflict, 'underpaid');
  assert.equal(flagged.amount_paid, 25.5);

  const res = await recordPayment({ invoiceId: invoice, paymentMethod: 'check' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.payment_method, 'check');
  assert.equal(row.amount_paid, 80);
  assert.equal(row.payment_conflict, null);
  assert.match(row.payment_conflict_note, /Remaining \$54\.50 paid by check\. With \$25\.50 paid through Stripe, the \$80\.00 total is paid\./);
  assert.equal(fake.invoices.get('in_texted')!.status, 'void');
});

test('alc-dfl: a texted Stripe invoice paid in full in Stripe still blocks record-payment (409) even if another payment was short', async () => {
  const { db, fake, signedWebhook, recordPayment } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  await setRow(db, invoice, { stripe_payment_intent_id: 'pi_short' });
  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(piSucceeded(invoice, 'pi_short', 2000));
  warned.mock.restore();
  // The customer also paid the texted link; its invoice.paid event has not arrived yet.
  fake.invoices.set('in_texted', { status: 'paid' });

  const res = await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' });
  assert.equal(res.status, 409);
  assert.match(res.json.error, /already paid this invoice through the texted payment link/);
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'unpaid');
  assert.equal(row.amount_paid, 20);
  assert.equal(row.payment_conflict, 'underpaid');
});

test('alc-dfl: an ordinary (not underpaid) record-payment adds no note and leaves the conflict columns alone', async () => {
  const { db, recordPayment } = await setup();
  const invoice = await insertInvoice(db, { total: 45.5 });
  const res = await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' });
  assert.deepEqual(res.json, { success: true, invoiceId: invoice, stripe_invoice: 'none' });
  const row = await invoiceRow(db, invoice);
  assert.equal(row.amount_paid, 45.5);
  assert.equal(row.payment_conflict, null);
  assert.equal(row.payment_conflict_note, null);
});

test('alc-dfl: an in-app card payment is refused (409) for an invoice part paid through Stripe, so the customer is not charged the full total again', async () => {
  const { db, fake, payIntent } = await setup();
  const invoice = await insertInvoice(db, { total: 80 });
  await setRow(db, invoice, { amount_paid: 50, payment_conflict: 'underpaid', payment_conflict_note: 'x' });
  const res = await payIntent({ invoiceId: invoice });
  assert.equal(res.status, 409);
  assert.match(res.json.error, /Part of this invoice was already paid/);
  assert.equal(fake.find('paymentIntents.create').length, 0);
});

// ---------- 3. Refund recorded ----------

const PAID_TWICE_NOTE = '2026-12-01: Stripe invoice in_texted paid $80.00 by card, but this invoice was already paid by cash. Refund needed.';

async function paidTwice(db: TestDb): Promise<string> {
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  await setRow(db, invoice, {
    payment_status: 'paid',
    payment_method: 'cash',
    amount_paid: 80,
    paid_at: '2026-11-28T15:00:00Z',
    payment_conflict: 'paid_twice',
    payment_conflict_note: PAID_TWICE_NOTE,
  });
  return invoice;
}

test('alc-dfl acceptance 3: Refund recorded clears the paid-twice flag and stores a dated note; the payment record is unchanged', async () => {
  const { db, recordRefund } = await setup({ stripe: false });
  const invoice = await paidTwice(db);
  const res = await recordRefund({ invoiceId: invoice, note: '  Refunded the $80.00 card payment in Stripe  ' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json, { success: true, invoiceId: invoice });

  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_conflict, null);
  assert.equal(row.payment_conflict_note, `${PAID_TWICE_NOTE}\n${TODAY}: Refund recorded. Refunded the $80.00 card payment in Stripe`);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.payment_method, 'cash');
  assert.equal(row.amount_paid, 80);
});

test('alc-dfl acceptance 3: without a note, Refund recorded still stores a dated line', async () => {
  const { db, recordRefund } = await setup();
  const invoice = await paidTwice(db);
  assert.equal((await recordRefund({ invoiceId: invoice })).status, 200);
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_conflict, null);
  assert.equal(row.payment_conflict_note, `${PAID_TWICE_NOTE}\n${TODAY}: Refund recorded.`);
});

test('alc-dfl: after Refund recorded, the same duplicate Stripe payment re-delivered does not raise the flag again', async () => {
  const { db, signedWebhook, recordRefund } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  await setRow(db, invoice, { payment_status: 'paid', payment_method: 'cash', amount_paid: 80, paid_at: '2026-11-28T15:00:00Z' });
  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted', 8000));
  assert.equal((await invoiceRow(db, invoice)).payment_conflict, 'paid_twice');
  assert.equal((await recordRefund({ invoiceId: invoice, note: 'refunded' })).status, 200);
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted', 8000));
  warned.mock.restore();
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_conflict, null);
  assert.equal(String(row.payment_conflict_note).split('\n').length, 2);
});

test('alc-dfl: Refund recorded refuses anything but a paid-twice invoice, bad input and no session, changing nothing', async () => {
  const { db, recordRefund } = await setup();
  const clean = await insertInvoice(db);
  const underpaid = await insertInvoice(db);
  await setRow(db, underpaid, { payment_conflict: 'underpaid', payment_conflict_note: 'short' });
  const linkOpen = await insertInvoice(db);
  await setRow(db, linkOpen, { payment_status: 'paid', payment_conflict: 'link_open', payment_conflict_note: 'open' });
  const flagged = await paidTwice(db);
  const snapshot = async () => Promise.all([clean, underpaid, linkOpen, flagged].map((id) => invoiceRow(db, id)));
  const before = await snapshot();

  assert.equal((await recordRefund({ invoiceId: clean })).status, 409);
  assert.equal((await recordRefund({ invoiceId: underpaid })).status, 409);
  assert.equal((await recordRefund({ invoiceId: linkOpen })).status, 409);
  assert.equal((await recordRefund({})).status, 400);
  assert.equal((await recordRefund({ invoiceId: 'not-a-uuid' })).status, 404);
  assert.equal((await recordRefund({ invoiceId: '33333333-3333-4333-8333-333333333333' })).status, 404);
  assert.equal((await recordRefund({ invoiceId: flagged, note: 42 })).status, 400);
  assert.equal((await recordRefund({ invoiceId: flagged, note: 'x'.repeat(501) })).status, 400);
  assert.equal((await recordRefund({ invoiceId: flagged, note: 'ok' }, false)).status, 401);

  assert.deepEqual(await snapshot(), before);
});

// ---------- 4. in-app payment intent voids the texted invoice first ----------

test('alc-dfl acceptance 4: create-payment-intent for an invoice with an open texted Stripe invoice voids it before creating the intent', async () => {
  const { db, fake, payIntent } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });

  const res = await payIntent({ invoiceId: invoice });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json, { clientSecret: 'pi_app_secret', paymentIntentId: 'pi_app' });
  assert.equal(fake.invoices.get('in_texted')!.status, 'void');
  const order = fake.calls.map((c) => c.method);
  assert.ok(order.indexOf('invoices.voidInvoice') >= 0 && order.indexOf('invoices.voidInvoice') < order.indexOf('paymentIntents.create'), order.join(', '));
  assert.equal((await invoiceRow(db, invoice)).stripe_payment_intent_id, 'pi_app');
});

test('alc-dfl acceptance 4: if the void fails, no intent is created and the invoice is unchanged', async () => {
  const { db, fake, payIntent } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });
  const before = await invoiceRow(db, invoice);

  fake.state.voidError = Object.assign(new Error('api down'), { code: 'api_error' });
  const errors = mock.method(console, 'error', () => {});
  const res = await payIntent({ invoiceId: invoice });
  errors.mock.restore();
  assert.equal(res.status, 502);
  assert.match(res.json.error, /Could not cancel the payment link texted for this invoice/);
  assert.equal(fake.find('paymentIntents.create').length, 0);
  assert.deepEqual(await invoiceRow(db, invoice), before);

  // A failed retrieve (Stripe unreachable) is the same: no intent.
  fake.state.voidError = null;
  fake.state.retrieveError = Object.assign(new Error('timeout'), { code: 'api_connection_error' });
  const errors2 = mock.method(console, 'error', () => {});
  assert.equal((await payIntent({ invoiceId: invoice })).status, 502);
  errors2.mock.restore();
  assert.equal(fake.find('paymentIntents.create').length, 0);
});

test('alc-dfl: create-payment-intent when the customer already paid the texted link is 409 with no intent', async () => {
  const { db, fake, payIntent } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'paid' });
  const res = await payIntent({ invoiceId: invoice });
  assert.equal(res.status, 409);
  assert.match(res.json.error, /already paid this invoice through the texted payment link/);
  assert.equal(fake.find('paymentIntents.create').length, 0);
  assert.equal((await invoiceRow(db, invoice)).stripe_payment_intent_id, null);
});

test('alc-dfl: create-payment-intent with a void, draft or unknown texted invoice, or none, still creates the intent', async () => {
  const { db, fake, payIntent } = await setup();
  for (const [stripeId, status] of [['in_void', 'void'], ['in_draft', 'draft'], ['in_gone', null], [null, null]] as const) {
    const invoice = await insertInvoice(db, { total: 10, stripe_invoice_id: stripeId });
    if (stripeId && status) fake.invoices.set(stripeId, { status });
    const warned = mock.method(console, 'warn', () => {});
    const res = await payIntent({ invoiceId: invoice });
    warned.mock.restore();
    assert.equal(res.status, 200, `${stripeId}: ${JSON.stringify(res.json)}`);
  }
  assert.equal(fake.find('invoices.del').length, 1);
  assert.equal(fake.find('invoices.voidInvoice').length, 0);
  assert.equal(fake.find('paymentIntents.create').length, 4);
});

test('alc-dfl: a stored intent still in progress is refused before the texted invoice is touched', async () => {
  const { db, fake, payIntent } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });
  await setRow(db, invoice, { stripe_payment_intent_id: 'pi_old' });
  fake.stripe.paymentIntents.retrieve = async () => ({ status: 'processing', payment_method_types: ['us_bank_account'] });
  const res = await payIntent({ invoiceId: invoice });
  assert.equal(res.status, 409);
  assert.equal(fake.find('invoices.retrieve').length, 0);
  assert.equal(fake.invoices.get('in_texted')!.status, 'open');
});

// ---------- alc-0xd review note: a later successful void clears link_open ----------

test('alc-dfl: a link_open flag clears when a re-delivered payment voids the texted invoice', async () => {
  const { db, fake, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });
  fake.state.voidError = Object.assign(new Error('api down'), { code: 'api_error' });
  const errors = mock.method(console, 'error', () => {});
  await signedWebhook(piSucceeded(invoice, 'pi_app', 8000));
  errors.mock.restore();
  const flagged = await invoiceRow(db, invoice);
  assert.equal(flagged.payment_status, 'paid');
  assert.equal(flagged.payment_conflict, 'link_open');

  fake.state.voidError = null;
  await signedWebhook(piSucceeded(invoice, 'pi_app', 8000));
  const row = await invoiceRow(db, invoice);
  assert.equal(fake.invoices.get('in_texted')!.status, 'void');
  assert.equal(row.payment_conflict, null);
  const lines = String(row.payment_conflict_note).split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[1], `${TODAY}: Texted Stripe invoice in_texted is now void.`);
  assert.equal(row.payment_status, 'paid');
});

test('alc-dfl: a re-delivered void never clears paid_twice, and a link_open flag stays while the void keeps failing', async () => {
  const { db, fake, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });
  fake.state.voidError = Object.assign(new Error('api down'), { code: 'api_error' });
  const errors = mock.method(console, 'error', () => {});
  await signedWebhook(piSucceeded(invoice, 'pi_app', 8000));
  await signedWebhook(piSucceeded(invoice, 'pi_app', 8000));
  errors.mock.restore();
  assert.equal((await invoiceRow(db, invoice)).payment_conflict, 'link_open');

  await setRow(db, invoice, { payment_conflict: 'paid_twice' });
  fake.state.voidError = null;
  await signedWebhook(piSucceeded(invoice, 'pi_app', 8000));
  assert.equal((await invoiceRow(db, invoice)).payment_conflict, 'paid_twice');
});

// ---------- alc-85m ----------

const sendExisting = (post: (p: string, b: unknown) => Promise<{ status: number; json: any }>, id: string) =>
  post('/api/stripe/send-invoice', { existingInvoiceId: id });

test('alc-85m (1): text-invoice for a part-paid invoice is 409 and makes no Stripe call (the customer is never asked for the full total again)', async () => {
  const { db, fake, post } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  await setRow(db, invoice, { amount_paid: 50, payment_conflict: 'underpaid', payment_conflict_note: 'short' });
  fake.invoices.set('in_texted', { status: 'paid' });
  const before = await invoiceRow(db, invoice);

  const existing = await sendExisting(post, invoice);
  assert.equal(existing.status, 409);
  assert.match(existing.json.error, /Part of this invoice was already paid/);

  const fresh = await post('/api/stripe/send-invoice', { invoiceId: invoice, jobData: { customer_id: before.customer_id, service_type: 'mowing', total: 80 } });
  assert.equal(fresh.status, 409);
  assert.match(fresh.json.error, /Part of this invoice was already paid/);

  assert.equal(fake.calls.filter((c) => c.method.startsWith('invoices.') || c.method.startsWith('invoiceItems.')).length, 0);
  assert.deepEqual(await invoiceRow(db, invoice), before);
});

test('alc-85m (1): an invoice with nothing paid is still sent as before (the guard is only for part-paid)', async () => {
  const { db, fake, post } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });
  const res = await sendExisting(post, invoice);
  assert.notEqual(res.status, 409);
});

const LINK_OPEN_NOTE = '2026-12-01: Payment pi_app settled this invoice, but its texted Stripe invoice in_texted could not be voided. Void it in Stripe so the customer cannot pay twice.';

test('alc-85m (3): Refund recorded keeps a link_open flag that was hidden under paid-twice, where the texted link really is still open', async () => {
  const { db, fake, recordRefund } = await setup();
  const invoice = await paidTwice(db);
  fake.invoices.set('in_texted', { status: 'open' });
  await setRow(db, invoice, { payment_conflict_note: `${LINK_OPEN_NOTE}\n${PAID_TWICE_NOTE}` });
  assert.equal((await recordRefund({ invoiceId: invoice })).status, 200);
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_conflict, 'link_open');
  assert.equal(row.payment_conflict_note, `${LINK_OPEN_NOTE}\n${PAID_TWICE_NOTE}\n${TODAY}: Refund recorded.`);
});

test('alc-85m (3): Refund recorded does not bring back a link_open flag whose texted invoice was voided afterwards', async () => {
  const { db, fake, recordRefund } = await setup();
  const invoice = await paidTwice(db);
  fake.invoices.set('in_texted', { status: 'void' });
  await setRow(db, invoice, {
    payment_conflict_note: `${LINK_OPEN_NOTE}\n${TODAY}: Texted Stripe invoice in_texted is now void.\n${PAID_TWICE_NOTE}`,
  });
  assert.equal((await recordRefund({ invoiceId: invoice })).status, 200);
  assert.equal((await invoiceRow(db, invoice)).payment_conflict, null);
});

test('alc-85m (3): Refund recorded keeps an underpaid flag that was hidden under paid-twice, and clears it when nothing else remains', async () => {
  const { db, recordRefund } = await setup();
  const part = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  await setRow(db, part, { amount_paid: 50, payment_conflict: 'paid_twice', payment_conflict_note: PAID_TWICE_NOTE });
  assert.equal((await recordRefund({ invoiceId: part })).status, 200);
  assert.equal((await invoiceRow(db, part)).payment_conflict, 'underpaid');

  const done = await paidTwice(db);
  await setRow(db, done, { amount_paid: 80 });
  assert.equal((await recordRefund({ invoiceId: done })).status, 200);
  assert.equal((await invoiceRow(db, done)).payment_conflict, null);
});

test('alc-85m (4): /api/query cannot insert an invoice with a payment column set; an ordinary insert still works', async () => {
  const { db, query } = await setup();
  const { rows: c } = await db.query<{ id: string }>(`insert into customers (name, phone, property_address) values ('J', '502-555-0100', '1 Main St') returning id`);
  const base = { customer_id: c[0].id, due_date: '2026-12-07', subtotal: 80, total: 80 };
  for (const [col, value] of Object.entries(SERVER_OWNED)) {
    const res = await query({ table: 'invoices', action: 'insert', values: { ...base, invoice_number: 'X-' + col, [col]: value } });
    assert.equal(res.status, 400, col);
    assert.equal(res.json.error.code, 'COLUMN_NOT_WRITABLE', col);
  }
  const bulk = await query({ table: 'invoices', action: 'insert', values: [{ ...base, invoice_number: 'X-1' }, { ...base, invoice_number: 'X-2', payment_status: 'paid' }] });
  assert.equal(bulk.status, 400);
  assert.equal((await db.query('select 1 from invoices')).rows.length, 0);

  const ok = await query({ table: 'invoices', action: 'insert', values: { ...base, invoice_number: 'X-OK' }, returning: 'invoice_number' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.data, [{ invoice_number: 'X-OK' }]);
});

test('alc-85m (4): /api/query cannot hard-delete an invoice; delete-invoice (soft delete) still works', async () => {
  const { db, fake, query, post } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });
  for (const filters of [[{ col: 'id', op: 'eq', value: invoice }], [{ col: 'id', op: 'in', value: [invoice] }]]) {
    const res = await query({ table: 'invoices', action: 'delete', filters });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'DELETE_NOT_ALLOWED');
  }
  assert.equal((await db.query('select 1 from invoices where id = $1', [invoice])).rows.length, 1);
  assert.equal(fake.find('invoices.voidInvoice').length, 0);

  const res = await post('/api/stripe/delete-invoice', { invoiceId: invoice });
  assert.equal(res.status, 200);
  assert.equal(fake.invoices.get('in_texted')!.status, 'void');
  assert.notEqual((await invoiceRow(db, invoice)).deleted_at, null);
});

// ---------- alc-85m round 2: link_open comes back only if Stripe says the link is still payable ----------

test('alc-85m round 2: void failed, then the customer paid the texted link: Refund recorded does not raise link_open', async () => {
  const { db, fake, signedWebhook, recordRefund } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });
  fake.state.voidError = Object.assign(new Error('api down'), { code: 'api_error' });
  const errors = mock.method(console, 'error', () => {});
  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(piSucceeded(invoice, 'pi_app', 8000));
  assert.equal((await invoiceRow(db, invoice)).payment_conflict, 'link_open');
  // The customer pays the texted link too.
  fake.invoices.get('in_texted')!.status = 'paid';
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted', 8000));
  errors.mock.restore();
  warned.mock.restore();
  assert.equal((await invoiceRow(db, invoice)).payment_conflict, 'paid_twice');

  assert.equal((await recordRefund({ invoiceId: invoice })).status, 200);
  assert.equal((await invoiceRow(db, invoice)).payment_conflict, null);
});

test('alc-85m round 2: void failed, paid-twice hid it, a re-delivered event then voids the link: Refund recorded does not raise link_open', async () => {
  const { db, fake, signedWebhook, recordRefund } = await setup();
  const invoice = await insertInvoice(db, { total: 80, stripe_invoice_id: 'in_texted' });
  fake.invoices.set('in_texted', { status: 'open' });
  fake.state.voidError = Object.assign(new Error('api down'), { code: 'api_error' });
  const errors = mock.method(console, 'error', () => {});
  await signedWebhook(piSucceeded(invoice, 'pi_app', 8000));
  errors.mock.restore();
  await setRow(db, invoice, { payment_conflict: 'paid_twice' });
  fake.state.voidError = null;
  await signedWebhook(piSucceeded(invoice, 'pi_app', 8000));
  assert.equal(fake.invoices.get('in_texted')!.status, 'void');
  assert.equal((await invoiceRow(db, invoice)).payment_conflict, 'paid_twice');

  assert.equal((await recordRefund({ invoiceId: invoice })).status, 200);
  assert.equal((await invoiceRow(db, invoice)).payment_conflict, null);
});

test('alc-85m round 2: if Stripe cannot be asked about the texted link, the refund is refused and changes nothing', async () => {
  const { db, fake, recordRefund } = await setup();
  const invoice = await paidTwice(db);
  await setRow(db, invoice, { payment_conflict_note: `${LINK_OPEN_NOTE}
${PAID_TWICE_NOTE}` });
  fake.state.retrieveError = new Error('api down');
  const errors = mock.method(console, 'error', () => {});
  const before = await invoiceRow(db, invoice);
  const res = await recordRefund({ invoiceId: invoice });
  errors.mock.restore();
  assert.equal(res.status, 502);
  assert.deepEqual(await invoiceRow(db, invoice), before);
});
