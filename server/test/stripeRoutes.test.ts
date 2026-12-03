import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Stripe from 'stripe';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { getSessionUser } from '../src/auth/sessions.ts';
import { registerAuthRoutes } from '../src/auth/routes.ts';
import { photoLinkSig } from '../src/storage/routes.ts';
import { registerStripeRoutes, type StripeLike } from '../src/stripe/routes.ts';
import { createTestDb } from './helpers.ts';

const ORIGIN = 'https://app.example';
const PASSWORD = 'correct horse battery';
const EMAIL = 'aaron@example.com';
const PHOTO_SECRET = 'photo-link-test-secret';
const WEBHOOK_SECRET = 'whsec_test_secret';
const HOSTED = 'https://invoice.stripe.com/i/in_test_1';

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

// Records every call; only webhooks is the real (pure, offline) Stripe implementation.
function fakeStripe() {
  const calls: Call[] = [];
  const state = {
    fail: null as string | null,
    retrieveError: null as unknown,
    existingEmail: null as string | null,
    piTypes: ['card'],
    piStatus: 'requires_payment_method',
    // Runs inside paymentIntents.create before it returns: simulates another request or a webhook
    // changing the invoice while the intent is being created.
    onCreate: null as null | (() => Promise<void>),
    cancelError: null as unknown,
    // The texted Stripe invoice as Stripe sees it (invoices.retrieve / voidInvoice).
    stripeInvoiceStatus: 'open' as string | null,
    stripeInvoiceRetrieveError: null as unknown,
    voidError: null as unknown,
    // Runs inside invoices.voidInvoice before it returns: lets a test look at the row mid-flow.
    onVoid: null as null | (() => Promise<void>),
    // The total (cents) Stripe reports for an invoice this fake did not create (e.g. 'in_prev').
    stripeInvoiceTotal: null as number | null,
    // Runs inside invoices.finalizeInvoice before it returns (alc-lwo).
    onFinalize: null as null | ((id: string) => Promise<void>),
    // alc-dud: run inside invoices.create (after the draft exists) and invoiceItems.create (before
    // the item is added): another request changing the invoice while a send is in flight.
    onInvoiceCreate: null as null | ((id: string) => Promise<void>),
    onInvoiceItem: null as null | ((invoiceId: string) => Promise<void>),
    // alc-dud round 2: runs inside invoices.retrieve before it answers (lets a test hold one
    // request's Stripe call), and a failure for invoices.del.
    onInvoiceRetrieve: null as null | ((id: string) => Promise<void>),
    delError: null as unknown,
  };
  // alc-lwo: the Stripe invoices this fake created, keyed by id, and Stripe's idempotency: the same
  // key returns the same invoice (or invoice item) instead of creating another.
  const created = new Map<string, { status: string; total: number }>();
  const byKey = new Map<string, string>();
  const itemKeys = new Set<string>();
  // alc-dud: like Stripe, a deleted invoice is gone: retrieve, finalize and new items fail.
  const deletedIds = new Set<string>();
  const noSuchInvoice = (id: string) => Object.assign(new Error(`No such invoice: '${id}'`), { code: 'resource_missing' });
  let invoiceSeq = 0;
  const rec = (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
    if (state.fail) throw new Error(state.fail);
  };
  const real = new Stripe('sk_test_offline');
  const stripe: StripeLike = {
    paymentIntents: {
      async create(params) {
        rec('paymentIntents.create', params);
        if (state.onCreate) await state.onCreate();
        return { id: 'pi_test_1', status: 'requires_payment_method', client_secret: 'pi_test_1_secret_xyz' };
      },
      async retrieve(id) {
        rec('paymentIntents.retrieve', id);
        if (state.retrieveError) throw state.retrieveError;
        return { status: state.piStatus, payment_method_types: state.piTypes };
      },
      async cancel(id) {
        rec('paymentIntents.cancel', id);
        if (state.cancelError) throw state.cancelError;
        return {};
      },
    },
    customers: {
      async create(params) {
        rec('customers.create', params);
        return { id: 'cus_new' };
      },
      async retrieve(id) {
        rec('customers.retrieve', id);
        return { email: state.existingEmail };
      },
      async update(id, params) {
        rec('customers.update', id, params);
        return {};
      },
    },
    invoices: {
      async create(params, options) {
        rec('invoices.create', params, options);
        const replay = byKey.get(options.idempotencyKey);
        if (replay) return { id: replay };
        const id = `in_test_${++invoiceSeq}`;
        byKey.set(options.idempotencyKey, id);
        created.set(id, { status: 'draft', total: 0 });
        if (state.onInvoiceCreate) await state.onInvoiceCreate(id);
        return { id };
      },
      async finalizeInvoice(id) {
        rec('invoices.finalizeInvoice', id);
        if (state.onFinalize) await state.onFinalize(id);
        if (deletedIds.has(id)) throw noSuchInvoice(id);
        const inv = created.get(id);
        if (inv) {
          if (inv.status !== 'draft') throw Object.assign(new Error('This invoice is already finalized'), { code: 'invoice_unexpected_state' });
          inv.status = 'open';
        }
        return { id, hosted_invoice_url: hostedUrl(id) };
      },
      async retrieve(id) {
        rec('invoices.retrieve', id);
        if (state.onInvoiceRetrieve) await state.onInvoiceRetrieve(id);
        if (state.stripeInvoiceRetrieveError) throw state.stripeInvoiceRetrieveError;
        if (deletedIds.has(id)) throw noSuchInvoice(id);
        const inv = created.get(id);
        if (inv) return { id, status: inv.status, total: inv.total, hosted_invoice_url: inv.status === 'draft' ? null : hostedUrl(id) };
        return { id, status: state.stripeInvoiceStatus, total: state.stripeInvoiceTotal, hosted_invoice_url: `https://invoice.stripe.com/i/${id}` };
      },
      async voidInvoice(id) {
        rec('invoices.voidInvoice', id);
        if (state.onVoid) await state.onVoid();
        if (state.voidError) throw state.voidError;
        const inv = created.get(id);
        if (inv) inv.status = 'void';
        else state.stripeInvoiceStatus = 'void';
        return { id, status: 'void' };
      },
      // Stripe deletes only drafts; any other status is an error.
      async del(id) {
        rec('invoices.del', id);
        if (state.delError) throw state.delError;
        if (deletedIds.has(id)) throw noSuchInvoice(id);
        const status = created.get(id)?.status ?? state.stripeInvoiceStatus;
        if (status !== 'draft') {
          throw Object.assign(new Error('You can only delete draft invoices.'), { code: 'invoice_unexpected_state' });
        }
        deletedIds.add(id);
        const inv = created.get(id);
        if (inv) inv.status = 'deleted';
        return { id, object: 'invoice', deleted: true };
      },
    },
    invoiceItems: {
      async create(params, options) {
        rec('invoiceItems.create', params, options);
        if (state.onInvoiceItem) await state.onInvoiceItem(params.invoice);
        if (deletedIds.has(params.invoice)) throw noSuchInvoice(params.invoice);
        if (options?.idempotencyKey && itemKeys.has(options.idempotencyKey)) return {};
        if (options?.idempotencyKey) itemKeys.add(options.idempotencyKey);
        const inv = created.get(params.invoice);
        if (inv) inv.total += params.amount;
        return {};
      },
    },
    webhooks: real.webhooks,
  };
  const find = (method: string) => calls.filter((c) => c.method === method);
  return { stripe, calls, state, find, created };
}

// The first invoice a fake creates has the HOSTED link the older tests expect.
const hostedUrl = (id: string) => (id === 'in_test_1' ? HOSTED : `https://invoice.stripe.com/i/${id}`);

async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function setup(
  opts: { stripe?: boolean; webhookSecret?: boolean; photoSecret?: boolean; failInvoiceUpdates?: boolean; now?: Date } = {},
) {
  const fake = fakeStripe();
  const config: Config = {
    databaseUrl: 'x',
    appOrigin: ORIGIN,
    port: 0,
    cookieSecure: true,
    netlifyProxySecret: null,
    storage: null,
    photoLinkSecret: opts.photoSecret === false ? null : PHOTO_SECRET,
    stripe:
      opts.stripe === false
        ? null
        : { secretKey: 'sk_test_x', webhookSecret: opts.webhookSecret === false ? null : WEBHOOK_SECRET },
  };
  const db = await createTestDb({ business: true });
  dbs.push(db);
  await db.query('insert into app_users (email, password_hash) values ($1, $2)', [EMAIL, await hashPassword(PASSWORD)]);
  // The routes' view of the DB; failInvoiceUpdates makes every invoice UPDATE throw, and
  // faults.inserts / faults.updates make the next N invoice INSERTs / UPDATEs throw (alc-lwo).
  const faults = { inserts: 0, updates: 0 };
  const routeDb: Db = {
    async query<R>(text: string, params?: unknown[]) {
      if (/^\s*update invoices/i.test(text) && (opts.failInvoiceUpdates || (faults.updates > 0 && faults.updates--))) {
        throw new Error('connection terminated unexpectedly');
      }
      if (/^\s*insert into invoices/i.test(text) && faults.inserts > 0 && faults.inserts--) {
        throw new Error('connection terminated unexpectedly');
      }
      return db.query<R>(text, params);
    },
  };
  const base = await listen(
    http.createServer(
      createApp({
        db,
        config,
        resolveUser: (token) => getSessionUser(db, token, new Date()),
        routes: (r) => {
          registerAuthRoutes(r, { db, config });
          registerStripeRoutes(r, { db: routeDb, config, stripe: opts.stripe === false ? null : fake.stripe, publicOrigin: ORIGIN, now: () => opts.now ?? new Date() });
        },
      }),
    ),
  );
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];

  const call = async (path: string, body: unknown, init: { auth?: boolean; origin?: string | null } = {}) => {
    const origin = init.origin === undefined ? ORIGIN : init.origin;
    const res = await fetch(base + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(origin === null ? {} : { origin }),
        ...(init.auth === false ? {} : { cookie }),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };
  const payIntent = (body: unknown, auth = true) => call('/api/stripe/create-payment-intent', body, { auth });
  const sendInvoice = (body: unknown, auth = true) => call('/api/stripe/send-invoice', body, { auth });
  const recordPayment = (body: unknown, auth = true) => call('/api/stripe/record-payment', body, { auth });
  const deleteInvoice = (body: unknown, auth = true) => call('/api/stripe/delete-invoice', body, { auth });

  // Stripe sends no Origin and no cookie; the payload bytes are what is signed.
  const webhook = async (payload: string, signature?: string) => {
    const res = await fetch(base + '/api/stripe/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(signature === undefined ? {} : { 'stripe-signature': signature }) },
      body: payload,
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };
  const signedWebhook = (event: unknown) => {
    const payload = JSON.stringify(event);
    return webhook(payload, Stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }));
  };
  return { db, fake, faults, base, cookie, call, payIntent, sendInvoice, recordPayment, deleteInvoice, webhook, signedWebhook };
}

type TestDb = Awaited<ReturnType<typeof setup>>['db'];

async function insertCustomer(db: TestDb, extra: { email?: string | null; stripe_customer_id?: string } = {}) {
  const { rows } = await db.query<{ id: string }>(
    `insert into customers (name, phone, email, property_address, stripe_customer_id)
     values ('Jane Doe', '502-555-0100', $1, '1 Main St', $2) returning id`,
    [extra.email === undefined ? 'jane@example.com' : extra.email, extra.stripe_customer_id ?? null],
  );
  return rows[0].id;
}

async function insertJob(db: TestDb, customerId: string, serviceType = 'mowing,edging') {
  const { rows } = await db.query<{ id: string }>(
    `insert into jobs (customer_id, service_type, scheduled_date) values ($1, $2, '2026-11-30') returning id`,
    [customerId, serviceType],
  );
  return rows[0].id;
}

async function insertInvoice(
  db: TestDb,
  customerId: string,
  extra: { job_id?: string; payment_status?: string; total?: number; notes?: string; stripe_invoice_id?: string; stripe_invoice_url?: string } = {},
) {
  const { rows } = await db.query<{ id: string }>(
    `insert into invoices (customer_id, job_id, invoice_number, due_date, subtotal, total, payment_status, notes, stripe_invoice_id, stripe_invoice_url)
     values ($1, $2, 'TEST-' || substr(md5(random()::text), 1, 6), '2026-12-07', $3, $3, $4, $5, $6, $7) returning id`,
    [
      customerId,
      extra.job_id ?? null,
      extra.total ?? 45.5,
      extra.payment_status ?? 'unpaid',
      extra.notes ?? null,
      extra.stripe_invoice_id ?? null,
      extra.stripe_invoice_url ?? null,
    ],
  );
  return rows[0].id;
}

async function invoiceRow(db: TestDb, id: string) {
  const { rows } = await db.query<Record<string, any>>('select * from invoices where id = $1', [id]);
  return rows[0];
}

const NEW_ID = '11111111-1111-4111-8111-111111111111';
// A fixed clock for the send-invoice tests: 2026-12-02T03:30Z is Dec 1, 10:30 pm in Louisville.
const LATE_EVENING = new Date('2026-12-02T03:30:00Z');

// ---------- create-payment-intent ----------

test('create-payment-intent on an unpaid invoice returns the client secret and stores the intent id', async () => {
  const { db, fake, payIntent } = await setup();
  const customer = await insertCustomer(db);
  const invoice = await insertInvoice(db, customer, { total: 45.5 });
  const { rows } = await db.query<{ invoice_number: string }>('select invoice_number from invoices where id = $1', [invoice]);

  const res = await payIntent({ invoiceId: invoice });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { clientSecret: 'pi_test_1_secret_xyz', paymentIntentId: 'pi_test_1' });
  assert.deepEqual(fake.find('paymentIntents.create')[0].args[0], {
    amount: 4550,
    currency: 'usd',
    payment_method_types: ['card'],
    metadata: { invoiceId: invoice, invoiceNumber: rows[0].invoice_number },
  });
  const row = await invoiceRow(db, invoice);
  assert.equal(row.stripe_payment_intent_id, 'pi_test_1');
  assert.equal(row.stripe_payment_status, 'requires_payment_method');
});

test('create-payment-intent for ACH adds the financial connections option', async () => {
  const { db, fake, payIntent } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db));
  assert.equal((await payIntent({ invoiceId: invoice, paymentMethodType: 'us_bank_account' })).status, 200);
  const params = fake.find('paymentIntents.create')[0].args[0] as Record<string, unknown>;
  assert.deepEqual(params.payment_method_types, ['us_bank_account']);
  assert.deepEqual(params.payment_method_options, {
    us_bank_account: { financial_connections: { permissions: ['payment_method'] } },
  });
});

test('create-payment-intent errors: paid 400, missing id 400, unknown 404, Stripe failure 500', async () => {
  const { db, fake, payIntent } = await setup();
  const customer = await insertCustomer(db);
  const paid = await insertInvoice(db, customer, { payment_status: 'paid' });
  assert.deepEqual(await payIntent({ invoiceId: paid }), { status: 400, json: { error: 'Invoice already paid' } });
  assert.deepEqual(await payIntent({}), { status: 400, json: { error: 'invoiceId is required' } });
  for (const invoiceId of [NEW_ID, 'not-a-uuid']) {
    assert.deepEqual(await payIntent({ invoiceId }), { status: 404, json: { error: 'Invoice not found' } });
  }
  assert.equal(fake.find('paymentIntents.create').length, 0);

  const unpaid = await insertInvoice(db, customer);
  fake.state.fail = 'Your card was declined.';
  const logged = mock.method(console, 'error', () => {});
  const failed = await payIntent({ invoiceId: unpaid });
  logged.mock.restore();
  assert.deepEqual(failed, { status: 500, json: { error: 'Your card was declined.' } });
  assert.equal((await invoiceRow(db, unpaid)).stripe_payment_intent_id, null);
});

test('alc-1ev: create-payment-intent accepts an invoice whose last payment failed (status 200, intent created)', async () => {
  const { db, fake, payIntent } = await setup();
  const customer = await insertCustomer(db);

  // Never had an intent stored (e.g. a failed texted-invoice payment).
  const bare = await insertInvoice(db, customer, { payment_status: 'failed', total: 30 });
  const first = await payIntent({ invoiceId: bare });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { clientSecret: 'pi_test_1_secret_xyz', paymentIntentId: 'pi_test_1' });
  assert.equal((fake.find('paymentIntents.create')[0].args[0] as { amount: number }).amount, 3000);
  assert.equal((await invoiceRow(db, bare)).stripe_payment_intent_id, 'pi_test_1');

  // The usual case: the webhook set 'failed' for the stored intent, which Stripe returns to
  // requires_payment_method. A retry by bank gets a new intent and the failed one is cancelled.
  const retried = await insertInvoice(db, customer, { payment_status: 'failed' });
  await db.query(
    `update invoices set stripe_payment_intent_id = 'pi_failed', stripe_payment_status = 'failed' where id = $1`,
    [retried],
  );
  fake.state.piStatus = 'requires_payment_method';
  const second = await payIntent({ invoiceId: retried, paymentMethodType: 'us_bank_account' });
  assert.equal(second.status, 200);
  assert.equal(second.json.clientSecret, 'pi_test_1_secret_xyz');
  assert.equal(fake.find('paymentIntents.create').length, 2);
  assert.deepEqual(fake.find('paymentIntents.cancel').map((c) => c.args[0]), ['pi_failed']);
  const row = await invoiceRow(db, retried);
  assert.equal(row.stripe_payment_intent_id, 'pi_test_1');
  assert.equal(row.stripe_payment_status, 'requires_payment_method');
  // The invoice stays 'failed' until the webhook reports the new intent's outcome.
  assert.equal(row.payment_status, 'failed');
});

test('create-payment-intent refuses 409 while a payment is processing', async () => {
  const { db, fake, payIntent } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { payment_status: 'processing' });
  assert.deepEqual(await payIntent({ invoiceId: invoice, paymentMethodType: 'us_bank_account' }), {
    status: 409,
    json: { error: 'A payment for this invoice is already processing' },
  });
  assert.equal(fake.calls.length, 0);
  assert.equal((await invoiceRow(db, invoice)).payment_status, 'processing');
});

test('create-payment-intent checks a stored intent: 409 while it is in progress, else a new one', async () => {
  const { db, fake, payIntent } = await setup();
  const customer = await insertCustomer(db);
  for (const status of ['processing', 'requires_action', 'succeeded']) {
    const invoice = await insertInvoice(db, customer);
    await db.query(`update invoices set stripe_payment_intent_id = 'pi_stored' where id = $1`, [invoice]);
    fake.state.piStatus = status;
    assert.deepEqual(
      await payIntent({ invoiceId: invoice }),
      { status: 409, json: { error: 'A payment for this invoice is already in progress' } },
      status,
    );
    assert.equal((await invoiceRow(db, invoice)).stripe_payment_intent_id, 'pi_stored', status);
  }
  assert.deepEqual(fake.find('paymentIntents.retrieve').map((c) => c.args[0]), ['pi_stored', 'pi_stored', 'pi_stored']);
  assert.equal(fake.find('paymentIntents.create').length, 0);
  assert.equal(fake.find('paymentIntents.cancel').length, 0);

  for (const status of ['requires_payment_method', 'requires_confirmation', 'canceled']) {
    const invoice = await insertInvoice(db, customer);
    await db.query(`update invoices set stripe_payment_intent_id = 'pi_stored' where id = $1`, [invoice]);
    fake.state.piStatus = status;
    const res = await payIntent({ invoiceId: invoice });
    assert.equal(res.status, 200, status);
    assert.equal(res.json.clientSecret, 'pi_test_1_secret_xyz', status);
    assert.equal((await invoiceRow(db, invoice)).stripe_payment_intent_id, 'pi_test_1', status);
  }
  assert.equal(fake.find('paymentIntents.create').length, 3);
  // The superseded intent is cancelled when it still can be; a canceled one is left alone.
  assert.deepEqual(fake.find('paymentIntents.cancel').map((c) => c.args[0]), ['pi_stored', 'pi_stored']);
});

test('create-payment-intent cancels a superseded stored intent after storing the new one; a failed cancel is logged by id only', async () => {
  const { db, fake, payIntent } = await setup();
  const customer = await insertCustomer(db);
  const invoice = await insertInvoice(db, customer);
  await db.query(`update invoices set stripe_payment_intent_id = 'pi_old' where id = $1`, [invoice]);
  fake.state.piStatus = 'requires_payment_method';
  const res = await payIntent({ invoiceId: invoice });
  assert.deepEqual(res, { status: 200, json: { clientSecret: 'pi_test_1_secret_xyz', paymentIntentId: 'pi_test_1' } });
  assert.deepEqual(fake.find('paymentIntents.cancel').map((c) => c.args[0]), ['pi_old']);
  assert.equal((await invoiceRow(db, invoice)).stripe_payment_intent_id, 'pi_test_1');
  assert.deepEqual(
    fake.calls.map((c) => c.method),
    ['paymentIntents.retrieve', 'paymentIntents.create', 'paymentIntents.cancel'],
  );

  // requires_capture is cancelable too; a failed cancel still answers 200 and logs ids only.
  const second = await insertInvoice(db, customer);
  await db.query(`update invoices set stripe_payment_intent_id = 'pi_held' where id = $1`, [second]);
  fake.state.piStatus = 'requires_capture';
  fake.state.cancelError = new Error('secret-bearing stripe message sk_test_x');
  const warned = mock.method(console, 'warn', () => {});
  const ok = await payIntent({ invoiceId: second });
  warned.mock.restore();
  assert.equal(ok.status, 200);
  assert.equal(ok.json.clientSecret, 'pi_test_1_secret_xyz');
  assert.equal((await invoiceRow(db, second)).stripe_payment_intent_id, 'pi_test_1');
  assert.deepEqual(fake.find('paymentIntents.cancel').map((c) => c.args[0]), ['pi_old', 'pi_held']);
  assert.equal(warned.mock.callCount(), 1);
  const line = JSON.stringify(warned.mock.calls[0].arguments);
  assert.ok(line.includes('pi_held') && line.includes(second), line);
  assert.ok(!line.includes('secret-bearing') && !line.includes('sk_test'), line);
});

test('create-payment-intent: the invoice paid or re-pointed while the intent was created is 409, and the new intent is cancelled', async () => {
  const { db, fake, payIntent } = await setup();
  const customer = await insertCustomer(db);

  // Stored intent A is requires_confirmation; the customer confirms it in another tab and A's
  // succeeded webhook marks the invoice paid while this request is creating intent B.
  const paid = await insertInvoice(db, customer);
  await db.query(`update invoices set stripe_payment_intent_id = 'pi_a' where id = $1`, [paid]);
  fake.state.piStatus = 'requires_confirmation';
  fake.state.onCreate = async () => {
    await db.query(
      `update invoices set payment_status = 'paid', stripe_payment_status = 'succeeded', paid_at = now() where id = $1`,
      [paid],
    );
  };
  const res = await payIntent({ invoiceId: paid });
  assert.deepEqual(res, { status: 409, json: { error: 'A payment for this invoice is already in progress' } });
  assert.deepEqual(fake.find('paymentIntents.cancel').map((c) => c.args[0]), ['pi_test_1']);
  const paidRow = await invoiceRow(db, paid);
  assert.equal(paidRow.payment_status, 'paid');
  assert.equal(paidRow.stripe_payment_intent_id, 'pi_a');
  assert.equal(paidRow.stripe_payment_status, 'succeeded');

  // A concurrent create stored its own intent first: this one loses, even with no intent read.
  const raced = await insertInvoice(db, customer);
  fake.state.onCreate = async () => {
    await db.query(
      `update invoices set stripe_payment_intent_id = 'pi_concurrent', stripe_payment_status = 'requires_payment_method' where id = $1`,
      [raced],
    );
  };
  fake.state.cancelError = new Error('cancel failed sk_test_x');
  const warned = mock.method(console, 'warn', () => {});
  const lost = await payIntent({ invoiceId: raced });
  warned.mock.restore();
  assert.deepEqual(lost, { status: 409, json: { error: 'A payment for this invoice is already in progress' } });
  assert.deepEqual(fake.find('paymentIntents.cancel').map((c) => c.args[0]), ['pi_test_1', 'pi_test_1']);
  assert.equal((await invoiceRow(db, raced)).stripe_payment_intent_id, 'pi_concurrent');
  assert.equal(warned.mock.callCount(), 1);
  const line = JSON.stringify(warned.mock.calls[0].arguments);
  assert.ok(line.includes('pi_test_1') && line.includes(raced), line);
  assert.ok(!line.includes('sk_test') && !line.includes('_secret_'), line);

  // The same race into processing (an ACH debit started on another intent) is also refused.
  const processing = await insertInvoice(db, customer);
  fake.state.cancelError = null;
  fake.state.onCreate = async () => {
    await db.query(`update invoices set payment_status = 'processing' where id = $1`, [processing]);
  };
  const refused = await payIntent({ invoiceId: processing });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.clientSecret, undefined);
  assert.equal((await invoiceRow(db, processing)).stripe_payment_intent_id, null);
});

test('create-payment-intent: a stored intent Stripe does not know is replaced; other retrieve errors are 500', async () => {
  const { db, fake, payIntent } = await setup();
  const customer = await insertCustomer(db);
  const stale = await insertInvoice(db, customer);
  await db.query(`update invoices set stripe_payment_intent_id = 'pi_other_mode' where id = $1`, [stale]);
  fake.state.retrieveError = Object.assign(new Error("No such payment_intent: 'pi_other_mode'"), {
    type: 'StripeInvalidRequestError',
    code: 'resource_missing',
    statusCode: 404,
  });
  const warned = mock.method(console, 'warn', () => {});
  const ok = await payIntent({ invoiceId: stale });
  warned.mock.restore();
  assert.deepEqual(ok, { status: 200, json: { clientSecret: 'pi_test_1_secret_xyz', paymentIntentId: 'pi_test_1' } });
  assert.equal(warned.mock.callCount(), 1);
  assert.deepEqual(fake.find('paymentIntents.retrieve').map((c) => c.args[0]), ['pi_other_mode']);
  assert.equal((await invoiceRow(db, stale)).stripe_payment_intent_id, 'pi_test_1');
  assert.equal(fake.find('paymentIntents.cancel').length, 0); // nothing to cancel for an unknown id

  const blocked = await insertInvoice(db, customer);
  await db.query(`update invoices set stripe_payment_intent_id = 'pi_stored' where id = $1`, [blocked]);
  fake.state.retrieveError = Object.assign(new Error('An error occurred with our connection to Stripe.'), {
    type: 'StripeConnectionError',
  });
  const logged = mock.method(console, 'error', () => {});
  const failed = await payIntent({ invoiceId: blocked });
  logged.mock.restore();
  assert.deepEqual(failed, { status: 500, json: { error: 'An error occurred with our connection to Stripe.' } });
  assert.equal(fake.find('paymentIntents.create').length, 1);
  assert.equal((await invoiceRow(db, blocked)).stripe_payment_intent_id, 'pi_stored');
});

test('create-payment-intent fails 500 without a client secret when the intent id cannot be stored', async () => {
  const { db, fake, payIntent } = await setup({ failInvoiceUpdates: true });
  const invoice = await insertInvoice(db, await insertCustomer(db));
  const logged = mock.method(console, 'error', () => {});
  const res = await payIntent({ invoiceId: invoice });
  logged.mock.restore();
  // The DB error stays server-side; the client gets a generic message.
  assert.deepEqual(res, { status: 500, json: { error: 'Could not save the payment. Please try again.' } });
  assert.equal(fake.find('paymentIntents.create').length, 1);
  const logs = JSON.stringify(logged.mock.calls.map((c) => c.arguments));
  assert.ok(logs.includes('connection terminated unexpectedly'), logs);
  assert.ok(!logs.includes('_secret_'));
});

// ---------- send-invoice ----------

test('send-invoice {invoiceId, jobData} creates the Stripe invoice and inserts the app invoice row', async () => {
  const { db, fake, sendInvoice } = await setup({ now: LATE_EVENING });
  const customer = await insertCustomer(db);
  const job = await insertJob(db, customer, 'mowing, leaf_removal,custom_thing');

  const res = await sendInvoice({
    invoiceId: NEW_ID,
    jobData: { customer_id: customer, job_id: job, service_type: 'mowing, leaf_removal,custom_thing', amount: 60.25, notes: 'Gate code 1234' },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { success: true, invoiceId: NEW_ID, stripe_invoice_id: 'in_test_1', hosted_invoice_url: HOSTED });

  assert.deepEqual(fake.find('customers.create')[0].args[0], {
    name: 'Jane Doe',
    phone: '502-555-0100',
    email: 'jane@example.com',
    metadata: { app_customer_id: customer },
  });
  const { rows: cust } = await db.query<{ stripe_customer_id: string }>('select stripe_customer_id from customers where id = $1', [customer]);
  assert.equal(cust[0].stripe_customer_id, 'cus_new');
  assert.deepEqual(fake.find('invoices.create')[0].args, [
    {
      customer: 'cus_new',
      collection_method: 'send_invoice',
      days_until_due: 7,
      auto_advance: false,
      metadata: { app_invoice_id: NEW_ID },
    },
    // alc-lwo: derived from the app invoice id and the amount, so a retry reuses the Stripe invoice.
    { idempotencyKey: `send-invoice-${NEW_ID}-6025` },
  ]);
  assert.deepEqual(fake.find('invoiceItems.create')[0].args[1], { idempotencyKey: "send-invoice-item-in_test_1" });
  assert.deepEqual(fake.find('invoiceItems.create')[0].args[0], {
    customer: 'cus_new',
    invoice: 'in_test_1',
    amount: 6025,
    currency: 'usd',
    description: 'Mowing, Leaf Removal, custom_thing',
  });
  assert.deepEqual(fake.find('invoices.finalizeInvoice')[0].args, ['in_test_1']);

  const row = await invoiceRow(db, NEW_ID);
  assert.equal(row.customer_id, customer);
  assert.equal(row.job_id, job);
  // At 03:30Z on Dec 2 it is still Dec 1 in Louisville: the date and the number say Dec 1.
  assert.equal(row.invoice_number, 'INV-20261201-001');
  assert.equal(row.invoice_date, '2026-12-01');
  assert.equal(row.due_date, '2026-12-08');
  assert.equal(row.subtotal, 60.25);
  assert.equal(row.tax, 0);
  assert.equal(row.total, 60.25);
  assert.equal(row.payment_status, 'unpaid');
  assert.equal(row.notes, 'Gate code 1234');
  assert.equal(row.stripe_invoice_id, 'in_test_1');
  assert.equal(row.stripe_invoice_url, HOSTED);

  // The next invoice the same day gets the next number; an existing Stripe customer is reused.
  const second = await sendInvoice({
    invoiceId: '22222222-2222-4222-8222-222222222222',
    jobData: { customer_id: customer, service_type: '', amount: 10, due_days: 14 },
  });
  assert.equal(second.status, 200);
  const row2 = await invoiceRow(db, '22222222-2222-4222-8222-222222222222');
  assert.equal(row2.invoice_number, 'INV-20261201-002');
  assert.equal(row2.invoice_date, '2026-12-01');
  assert.equal(row2.due_date, '2026-12-15'); // due_days 14
  assert.equal(row2.job_id, null);
  assert.equal(row2.notes, null);
  assert.equal(fake.find('customers.create').length, 1);
  assert.deepEqual(fake.find('customers.retrieve').map((c) => c.args[0]), ['cus_new']);
  assert.equal((fake.find('invoices.create')[1].args[0] as { days_until_due: number }).days_until_due, 14);
  assert.equal((fake.find('invoiceItems.create')[1].args[0] as { description: string }).description, 'Lawn care service');
});

test('send-invoice dates follow Louisville time: 8:30 pm EDT, and due dates across a DST change', async () => {
  // 2026-06-04T00:30Z is Jun 3, 8:30 pm EDT.
  const evening = await setup({ now: new Date('2026-06-04T00:30:00Z') });
  const c1 = await insertCustomer(evening.db);
  const r1 = await evening.sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: c1, service_type: '', amount: 10, due_days: 30 } });
  assert.equal(r1.status, 200);
  const row1 = await invoiceRow(evening.db, NEW_ID);
  assert.equal(row1.invoice_number, 'INV-20260603-001');
  assert.equal(row1.invoice_date, '2026-06-03');
  assert.equal(row1.due_date, '2026-07-03');

  // Mar 5 + 7 days crosses the spring-forward change (Mar 8): the due date is still exactly 7 days on.
  const spring = await setup({ now: new Date('2026-03-05T15:00:00Z') });
  const c2 = await insertCustomer(spring.db);
  await spring.sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: c2, service_type: '', amount: 10 } });
  const row2 = await invoiceRow(spring.db, NEW_ID);
  assert.equal(row2.invoice_date, '2026-03-05');
  assert.equal(row2.due_date, '2026-03-12');

  // Oct 28 + 7 crosses the fall-back change (Nov 1). Dec 31 at 11 pm Louisville is still Dec 31.
  const fall = await setup({ now: new Date('2026-10-28T15:00:00Z') });
  const c3 = await insertCustomer(fall.db);
  await fall.sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: c3, service_type: '', amount: 10 } });
  assert.equal((await invoiceRow(fall.db, NEW_ID)).due_date, '2026-11-04');
  const newYear = await setup({ now: new Date('2027-01-01T04:00:00Z') });
  const c4 = await insertCustomer(newYear.db);
  await newYear.sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: c4, service_type: '', amount: 10 } });
  const row4 = await invoiceRow(newYear.db, NEW_ID);
  assert.equal(row4.invoice_number, 'INV-20261231-001');
  assert.equal(row4.invoice_date, '2026-12-31');
  assert.equal(row4.due_date, '2027-01-07');
});

test('send-invoice uses a placeholder email and patches an existing Stripe customer that has none', async () => {
  const { db, fake, sendInvoice } = await setup();
  const noEmail = await insertCustomer(db, { email: null });
  await sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: noEmail, service_type: 'mowing', amount: 5 } });
  assert.equal(
    (fake.find('customers.create')[0].args[0] as { email: string }).email,
    `no-reply+${noEmail}@aaronslawncare.com`,
  );

  const existing = await insertCustomer(db, { stripe_customer_id: 'cus_old' });
  fake.state.existingEmail = null;
  await sendInvoice({
    invoiceId: '33333333-3333-4333-8333-333333333333',
    jobData: { customer_id: existing, service_type: 'mowing', amount: 5 },
  });
  assert.deepEqual(fake.find('customers.update')[0].args, ['cus_old', { email: 'jane@example.com' }]);
  assert.equal((fake.find('invoices.create')[1].args[0] as { customer: string }).customer, 'cus_old');
});

test('send-invoice photo link is a signed /api/p link on the app origin', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const { rows } = await db.query<{ id: string }>(
    `insert into photos (photo_type, storage_path, customer_id) values ('after', 'customers/c1/9-after.jpg', $1) returning id`,
    [customer],
  );
  const photoId = rows[0].id;

  const res = await sendInvoice({
    invoiceId: NEW_ID,
    jobData: { customer_id: customer, service_type: 'mowing', amount: 30 },
    photoPath: 'customers/c1/9-after.jpg',
  });
  assert.equal(res.status, 200);
  const description = (fake.find('invoiceItems.create')[0].args[0] as { description: string }).description;
  assert.equal(
    description,
    `Mowing — After photo: ${ORIGIN}/api/p?id=${photoId}&sig=${photoLinkSig(PHOTO_SECRET, photoId)}`,
  );
  assert.ok(description.includes('/api/p?id='));
  assert.ok(!/supabase|storageapi|amazonaws/.test(description));
  assert.equal('footer' in (fake.find('invoices.create')[0].args[0] as object), false);
});

test('send-invoice moves a too-long photo line to the footer, and omits a photo it cannot link', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const { rows } = await db.query<{ id: string }>(
    `insert into photos (photo_type, storage_path) values ('after', 'p/long.jpg') returning id`,
  );
  const photoId = rows[0].id;
  const longService = 'x'.repeat(400);

  await sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: customer, service_type: longService, amount: 1 }, photoPath: 'p/long.jpg' });
  assert.equal((fake.find('invoiceItems.create')[0].args[0] as { description: string }).description, longService);
  assert.equal(
    (fake.find('invoices.create')[0].args[0] as { footer: string }).footer,
    `After photo: ${ORIGIN}/api/p?id=${photoId}&sig=${photoLinkSig(PHOTO_SECRET, photoId)}`,
  );

  // No live photos row for the path (unknown or soft-deleted): no link, invoice still sent.
  await db.query(`insert into photos (photo_type, storage_path, deleted_at) values ('after', 'p/gone.jpg', now())`);
  for (const [i, photoPath] of ['p/unknown.jpg', 'p/gone.jpg'].entries()) {
    const res = await sendInvoice({
      invoiceId: `4444444${i}-4444-4444-8444-444444444444`,
      jobData: { customer_id: customer, service_type: 'mowing', amount: 1 },
      photoPath,
    });
    assert.equal(res.status, 200, photoPath);
    assert.equal((fake.find('invoiceItems.create')[i + 1].args[0] as { description: string }).description, 'Mowing');
  }
});

test('send-invoice without PHOTO_LINK_SECRET omits the photo link', async () => {
  const { db, fake, sendInvoice } = await setup({ photoSecret: false });
  const customer = await insertCustomer(db);
  await db.query(`insert into photos (photo_type, storage_path) values ('after', 'p/a.jpg')`);
  const res = await sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: customer, service_type: 'mowing', amount: 1 }, photoPath: 'p/a.jpg' });
  assert.equal(res.status, 200);
  assert.equal((fake.find('invoiceItems.create')[0].args[0] as { description: string }).description, 'Mowing');
});

// alc-mf0 round 3: a texted link must never be offered while an in-app payment is still open at
// Stripe: the customer could pay the link and then verify the microdeposits, and be charged twice.
test('alc-mf0: send-invoice refuses 409 while the stored payment intent awaits the customer, is processing or succeeded', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const wording: Record<string, RegExp> = {
    requires_action: /waiting for the customer to verify their bank account.*Nothing was sent/,
    processing: /still going through Stripe.*Nothing was sent/,
    succeeded: /already taken a card or bank payment.*Nothing was sent/,
  };
  for (const [piStatus, pattern] of Object.entries(wording)) {
    const invoice = await insertInvoice(db, customer);
    await setRow(db, invoice, { stripe_payment_intent_id: 'pi_app', stripe_payment_status: 'requires_payment_method' });
    fake.calls.length = 0;
    fake.state.piStatus = piStatus;
    fake.state.piTypes = ['us_bank_account'];
    const res = await sendInvoice({ existingInvoiceId: invoice });
    assert.equal(res.status, 409, piStatus);
    assert.match(String((res.json as { error: string }).error), pattern, piStatus);
    assert.deepEqual(fake.calls.map((c) => [c.method, c.args[0]]), [['paymentIntents.retrieve', 'pi_app']], piStatus);
  }
});

test('alc-mf0: send-invoice goes ahead when the stored payment intent was canceled or never confirmed', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  for (const piStatus of ['canceled', 'requires_payment_method']) {
    const invoice = await insertInvoice(db, customer);
    await setRow(db, invoice, { stripe_payment_intent_id: 'pi_app', stripe_payment_status: 'requires_payment_method' });
    fake.state.piStatus = piStatus;
    const res = await sendInvoice({ existingInvoiceId: invoice });
    assert.equal(res.status, 200, piStatus);
  }
});

test('send-invoice {existingInvoiceId}: alreadyPaid, fast path, create, not found', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);

  const paid = await insertInvoice(db, customer, { payment_status: 'paid' });
  assert.deepEqual(await sendInvoice({ existingInvoiceId: paid }), {
    status: 200,
    json: { error: 'Invoice already paid', alreadyPaid: true, invoiceId: paid },
  });

  // An open Stripe invoice for the same total is reused: Stripe is only asked for its state (alc-lwo).
  const sent = await insertInvoice(db, customer, { stripe_invoice_id: 'in_prev', stripe_invoice_url: 'https://invoice.stripe.com/i/prev' });
  fake.state.stripeInvoiceTotal = 4550;
  assert.deepEqual(await sendInvoice({ existingInvoiceId: sent }), {
    status: 200,
    json: { success: true, invoiceId: sent, stripe_invoice_id: 'in_prev', hosted_invoice_url: 'https://invoice.stripe.com/i/prev' },
  });
  assert.deepEqual(fake.calls.map((c) => c.method), ['invoices.retrieve']);

  for (const existingInvoiceId of [NEW_ID, 'nope']) {
    assert.deepEqual(await sendInvoice({ existingInvoiceId }), { status: 404, json: { error: 'Invoice not found' } });
  }

  const job = await insertJob(db, customer, 'hedge_trimming');
  const withJob = await insertInvoice(db, customer, { job_id: job, total: 80, notes: 'ignored when a job exists' });
  const res = await sendInvoice({ existingInvoiceId: withJob });
  assert.deepEqual(res, {
    status: 200,
    json: { success: true, invoiceId: withJob, stripe_invoice_id: 'in_test_1', hosted_invoice_url: HOSTED },
  });
  const [params, options] = fake.find('invoices.create')[0].args as [Record<string, unknown>, { idempotencyKey: string }];
  assert.deepEqual(params, {
    customer: 'cus_new',
    collection_method: 'send_invoice',
    days_until_due: 7,
    auto_advance: false,
    metadata: { app_invoice_id: withJob },
  });
  assert.equal(options.idempotencyKey, `send-invoice-${withJob}-8000`);
  assert.deepEqual(fake.find('invoiceItems.create')[0].args[0], {
    customer: 'cus_new',
    invoice: 'in_test_1',
    amount: 8000,
    currency: 'usd',
    description: 'Hedge Trimming',
  });
  const row = await invoiceRow(db, withJob);
  assert.equal(row.stripe_invoice_id, 'in_test_1');
  assert.equal(row.stripe_invoice_url, HOSTED);

  // Without a job the notes describe the line item.
  const notesOnly = await insertInvoice(db, customer, { notes: 'Spring cleanup' });
  await sendInvoice({ existingInvoiceId: notesOnly });
  assert.equal((fake.find('invoiceItems.create')[1].args[0] as { description: string }).description, 'Spring cleanup');
});

test('send-invoice errors: bad input 400, unknown customer 500, Stripe failure 500 logged by message', async () => {
  const { db, fake, sendInvoice } = await setup();
  const invalid = { error: 'Invalid input: expected {invoiceId, jobData} or {existingInvoiceId}' };
  for (const body of [{}, { invoiceId: NEW_ID }, { existingInvoiceId: '' }, null, 'text']) {
    assert.deepEqual(await sendInvoice(body), { status: 400, json: invalid }, JSON.stringify(body));
  }

  const logged = mock.method(console, 'error', () => {});
  const unknown = await sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: NEW_ID, service_type: 'mowing', amount: 1 } });
  assert.deepEqual(unknown, { status: 500, json: { error: `Customer ${NEW_ID} not found` } });

  const customer = await insertCustomer(db);
  fake.state.fail = 'Missing email.';
  const failed = await sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: customer, service_type: 'mowing', amount: 1, notes: 'PRIVATE NOTE' } });
  logged.mock.restore();
  assert.deepEqual(failed, { status: 500, json: { error: 'Missing email.' } });
  assert.equal(await invoiceRow(db, NEW_ID), undefined);
  const text = JSON.stringify(logged.mock.calls.map((c) => c.arguments));
  assert.match(text, /Missing email\./);
  assert.ok(!text.includes('PRIVATE NOTE'));
  assert.ok(!text.includes('sk_test'));
});

// ---------- send-invoice: save first, idempotent retries, resend after a total change (alc-lwo) ----------

const STRIPE_INVOICE_CALLS = ['invoices.create', 'invoiceItems.create', 'invoices.finalizeInvoice'];
const quiet = () => mock.method(console, 'error', () => {});

test('send-invoice (a): the app row and its Stripe invoice id are saved before Stripe finalizes', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const job = await insertJob(db, customer, 'mowing');
  let atFinalize: Record<string, any> | undefined;
  fake.state.onFinalize = async () => {
    atFinalize = await invoiceRow(db, NEW_ID);
  };
  const res = await sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: customer, job_id: job, service_type: 'mowing', amount: 30 } });
  assert.equal(res.status, 200);
  assert.ok(atFinalize, 'the app row existed when Stripe finalized');
  assert.equal(atFinalize.stripe_invoice_id, 'in_test_1');
  assert.equal(atFinalize.payment_status, 'unpaid');
  assert.equal((await invoiceRow(db, NEW_ID)).stripe_invoice_url, HOSTED);
});

test('send-invoice (a): a failed save of the app row means no Stripe invoice and no finalize', async () => {
  const { db, fake, faults, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  faults.inserts = 1;
  const logged = quiet();
  const res = await sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: customer, service_type: 'mowing', amount: 30 } });
  logged.mock.restore();
  assert.equal(res.status, 500);
  for (const m of STRIPE_INVOICE_CALLS) assert.equal(fake.find(m).length, 0, m);
  assert.equal(await invoiceRow(db, NEW_ID), undefined);
});

test('send-invoice (a): a failed save of the Stripe invoice id means no finalize call', async () => {
  const { db, fake, faults, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  faults.updates = 1;
  const logged = quiet();
  const res = await sendInvoice({ invoiceId: NEW_ID, jobData: { customer_id: customer, service_type: 'mowing', amount: 30 } });
  logged.mock.restore();
  assert.equal(res.status, 500);
  assert.equal(fake.find('invoices.create').length, 1);
  assert.equal(fake.find('invoices.finalizeInvoice').length, 0);
  // The app row is kept (unpaid, no link), so a retry or a cash payment finds it.
  const row = await invoiceRow(db, NEW_ID);
  assert.equal(row.payment_status, 'unpaid');
  assert.equal(row.stripe_invoice_id, null);
});

test('send-invoice (b): a retry after a lost reply returns the same invoice; one Stripe invoice, finalized once', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const job = await insertJob(db, customer, 'mowing');
  const body = { invoiceId: NEW_ID, jobData: { customer_id: customer, job_id: job, service_type: 'mowing', amount: 30 } };
  const first = await sendInvoice(body);
  const again = await sendInvoice(body);
  assert.deepEqual(again, first);
  assert.equal(fake.created.size, 1);
  assert.equal(fake.find('invoices.create').length, 1);
  assert.equal(fake.find('invoices.finalizeInvoice').length, 1);
  assert.equal((await db.query('select 1 from invoices where job_id = $1', [job])).rows.length, 1);
});

test('send-invoice (b): a retry after the Stripe id failed to save reuses the Stripe invoice by idempotency key', async () => {
  const { db, fake, faults, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const body = { invoiceId: NEW_ID, jobData: { customer_id: customer, service_type: 'mowing', amount: 30 } };
  faults.updates = 1;
  const logged = quiet();
  assert.equal((await sendInvoice(body)).status, 500);
  logged.mock.restore();

  const res = await sendInvoice(body);
  assert.equal(res.status, 200);
  assert.equal(res.json.stripe_invoice_id, 'in_test_1');
  const keys = fake.find('invoices.create').map((c) => (c.args[1] as { idempotencyKey: string }).idempotencyKey);
  assert.deepEqual(keys, [`send-invoice-${NEW_ID}-3000`, `send-invoice-${NEW_ID}-3000`]);
  assert.equal(fake.created.size, 1, 'Stripe holds one invoice');
  assert.equal(fake.created.get('in_test_1')?.total, 3000, 'with one line item');
  assert.equal(fake.find('invoices.finalizeInvoice').length, 1);
  assert.equal((await invoiceRow(db, NEW_ID)).stripe_invoice_id, 'in_test_1');
});

test('send-invoice (b): a retry after Stripe finalized but the link failed to save reuses the open invoice', async () => {
  const { db, fake, faults, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const body = { invoiceId: NEW_ID, jobData: { customer_id: customer, service_type: 'mowing', amount: 30 } };
  fake.state.onFinalize = async () => {
    faults.updates = 1; // the save of the hosted link, after finalize, fails
  };
  const logged = quiet();
  assert.equal((await sendInvoice(body)).status, 500);
  logged.mock.restore();
  fake.state.onFinalize = null;

  const res = await sendInvoice(body);
  assert.deepEqual(res.json, { success: true, invoiceId: NEW_ID, stripe_invoice_id: 'in_test_1', hosted_invoice_url: HOSTED });
  assert.equal(fake.find('invoices.create').length, 1);
  assert.equal(fake.find('invoices.finalizeInvoice').length, 1);
  assert.equal((await invoiceRow(db, NEW_ID)).stripe_invoice_url, HOSTED);
});

test('send-invoice (b): a new app invoice id for a job that already has an invoice returns that invoice', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const job = await insertJob(db, customer, 'mowing');
  const jobData = { customer_id: customer, job_id: job, service_type: 'mowing', amount: 30 };
  const first = await sendInvoice({ invoiceId: NEW_ID, jobData });
  const other = '55555555-5555-4555-8555-555555555555';
  const second = await sendInvoice({ invoiceId: other, jobData });
  assert.deepEqual(second, first);
  assert.equal(await invoiceRow(db, other), undefined);
  assert.equal(fake.created.size, 1);

  // A job whose invoice was settled in cash (no Stripe invoice) gets no Stripe invoice at all.
  const cashJob = await insertJob(db, customer, 'mowing');
  const cash = await insertInvoice(db, customer, { job_id: cashJob, payment_status: 'paid' });
  const paid = await sendInvoice({ invoiceId: other, jobData: { ...jobData, job_id: cashJob } });
  assert.deepEqual(paid, { status: 200, json: { error: 'Invoice already paid', alreadyPaid: true, invoiceId: cash } });
  assert.equal(fake.created.size, 1);
});

test('send-invoice (c): resend after the total changed voids the old Stripe invoice and creates a new one', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const id = await insertInvoice(db, customer, { total: 80, stripe_invoice_id: 'in_prev', stripe_invoice_url: 'https://invoice.stripe.com/i/prev' });
  fake.state.stripeInvoiceStatus = 'open';
  fake.state.stripeInvoiceTotal = 4550; // texted at $45.50, since edited to $80

  const res = await sendInvoice({ existingInvoiceId: id });
  assert.equal(res.status, 200);
  assert.deepEqual(fake.find('invoices.voidInvoice').map((c) => c.args[0]), ['in_prev']);
  assert.equal(fake.state.stripeInvoiceStatus, 'void');
  assert.equal(fake.find('invoices.create').length, 1);
  assert.equal((fake.find('invoices.create')[0].args[1] as { idempotencyKey: string }).idempotencyKey, `send-invoice-${id}-8000-replaces-in_prev`);
  assert.equal(fake.created.get('in_test_1')?.total, 8000);
  assert.deepEqual(res.json, { success: true, invoiceId: id, stripe_invoice_id: 'in_test_1', hosted_invoice_url: HOSTED });
  const row = await invoiceRow(db, id);
  assert.equal(row.stripe_invoice_id, 'in_test_1');
  assert.equal(row.stripe_invoice_url, HOSTED);

  // Sent again with no change: the new invoice is reused, nothing voided or created.
  const again = await sendInvoice({ existingInvoiceId: id });
  assert.deepEqual(again, res);
  assert.equal(fake.find('invoices.voidInvoice').length, 1);
  assert.equal(fake.find('invoices.create').length, 1);
});

test('send-invoice (c): total changed but the old invoice cannot be voided or was paid: nothing new is created', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const id = await insertInvoice(db, customer, { total: 80, stripe_invoice_id: 'in_prev', stripe_invoice_url: 'https://invoice.stripe.com/i/prev' });
  fake.state.stripeInvoiceTotal = 4550;

  fake.state.voidError = new Error('Stripe is down');
  const logged = quiet();
  const failed = await sendInvoice({ existingInvoiceId: id });
  logged.mock.restore();
  assert.equal(failed.status, 502);
  assert.equal(fake.find('invoices.create').length, 0);
  assert.equal((await invoiceRow(db, id)).stripe_invoice_id, 'in_prev');

  fake.state.voidError = null;
  fake.state.stripeInvoiceStatus = 'paid';
  assert.deepEqual(await sendInvoice({ existingInvoiceId: id }), {
    status: 200,
    json: { error: 'Invoice already paid', alreadyPaid: true, invoiceId: id },
  });
  assert.equal(fake.find('invoices.create').length, 0);
});

test('send-invoice: an old Stripe invoice that is void or unknown to Stripe is replaced', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const id = await insertInvoice(db, customer, { stripe_invoice_id: 'in_prev', stripe_invoice_url: 'https://invoice.stripe.com/i/prev' });
  fake.state.stripeInvoiceStatus = 'void';
  const res = await sendInvoice({ existingInvoiceId: id });
  assert.equal(res.json.stripe_invoice_id, 'in_test_1');
  assert.equal(fake.find('invoices.voidInvoice').length, 0);

  const gone = await insertInvoice(db, customer, { stripe_invoice_id: 'in_gone', stripe_invoice_url: 'https://invoice.stripe.com/i/gone' });
  fake.state.stripeInvoiceRetrieveError = Object.assign(new Error('No such invoice'), { code: 'resource_missing' });
  const res2 = await sendInvoice({ existingInvoiceId: gone });
  assert.equal(res2.json.stripe_invoice_id, 'in_test_2');
});

test('send-invoice: a deleted invoice is not found', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const id = await insertInvoice(db, customer);
  await db.query('update invoices set deleted_at = now() where id = $1', [id]);
  assert.deepEqual(await sendInvoice({ existingInvoiceId: id }), { status: 404, json: { error: 'Invoice not found' } });
  assert.equal(fake.calls.length, 0);
});

// ---------- send-invoice: settled, deleted or processing while a send is in flight (alc-dud) ----------

const PROCESSING = { error: 'A payment for this invoice is already processing' };
const CHANGED = { error: 'This invoice changed while it was being sent. Please try again.' };
const newSend = (customer: string, extra: Record<string, unknown> = {}) => ({
  invoiceId: NEW_ID,
  jobData: { customer_id: customer, service_type: 'mowing', amount: 30, ...extra },
});

test('send-invoice: a cash payment recorded between the draft and finalize: never finalized, draft deleted, paid by cash', async () => {
  // (1) recorded before the Stripe id is saved: the save does not apply to a paid row.
  // (2) record-payment read the row before the id was saved, and its paid UPDATE lands after the
  //     save: the re-read just before finalize catches it.
  // (3) recorded after the save, through the route: record-payment deletes the draft itself.
  for (const window of ['before save', 'after save', 'record-payment route after save'] as const) {
    const { db, fake, sendInvoice, recordPayment } = await setup();
    const customer = await insertCustomer(db);
    let recorded: { status: number; json: any } | undefined;
    if (window === 'before save') {
      fake.state.onInvoiceCreate = async () => {
        recorded = await recordPayment({ invoiceId: NEW_ID, paymentMethod: 'cash' });
      };
    } else if (window === 'after save') {
      fake.state.onInvoiceItem = async () => {
        await setRow(db, NEW_ID, { payment_status: 'paid', payment_method: 'cash', amount_paid: 30, paid_at: PAID_AT });
      };
    } else {
      fake.state.onInvoiceItem = async () => {
        recorded = await recordPayment({ invoiceId: NEW_ID, paymentMethod: 'cash' });
      };
    }

    const res = await sendInvoice(newSend(customer));
    assert.deepEqual(res, { status: 200, json: { error: 'Invoice already paid', alreadyPaid: true, invoiceId: NEW_ID } }, window);
    assert.equal(fake.find('invoices.finalizeInvoice').length, 0, `${window}: never finalized`);
    assert.equal(fake.created.get('in_test_1')?.status, 'deleted', `${window}: the draft is deleted`);
    if (recorded) assert.equal(recorded.status, 200, window);
    const row = await invoiceRow(db, NEW_ID);
    assert.equal(row.payment_status, 'paid', window);
    assert.equal(row.payment_method, 'cash', window);
    assert.equal(row.stripe_invoice_url, null, window);
    if (window === 'before save') assert.equal(row.stripe_invoice_id, null, 'the paid row never got the Stripe id');
  }
});

test('send-invoice: a cash payment recorded while Stripe finalizes deletes the draft first; finalize fails and cash stands', async () => {
  const { db, fake, sendInvoice, recordPayment } = await setup();
  const customer = await insertCustomer(db);
  let recorded: { status: number; json: any } | undefined;
  fake.state.onFinalize = async () => {
    recorded = await recordPayment({ invoiceId: NEW_ID, paymentMethod: 'cash' });
  };
  const res = await sendInvoice(newSend(customer));
  assert.deepEqual(recorded, { status: 200, json: { success: true, invoiceId: NEW_ID, stripe_invoice: 'draft_deleted' } });
  assert.deepEqual(res, { status: 200, json: { error: 'Invoice already paid', alreadyPaid: true, invoiceId: NEW_ID } });
  assert.equal(fake.created.get('in_test_1')?.status, 'deleted', 'never opened, so never payable');
  const row = await invoiceRow(db, NEW_ID);
  assert.equal(row.payment_method, 'cash');
  assert.equal(row.stripe_invoice_url, null);
});

test('send-invoice: an invoice deleted between the draft and finalize gets no finalized Stripe invoice', async () => {
  for (const window of ['before save', 'after save'] as const) {
    const { db, fake, sendInvoice, deleteInvoice } = await setup();
    const customer = await insertCustomer(db);
    let deleted: { status: number; json: any } | undefined;
    const hook = async () => {
      deleted = await deleteInvoice({ invoiceId: NEW_ID });
    };
    if (window === 'before save') fake.state.onInvoiceCreate = hook;
    else fake.state.onInvoiceItem = hook;

    const res = await sendInvoice(newSend(customer));
    assert.deepEqual(res, { status: 409, json: CHANGED }, window);
    assert.equal(deleted?.status, 200, window);
    assert.equal(fake.find('invoices.finalizeInvoice').length, 0, `${window}: never finalized`);
    assert.equal(fake.created.get('in_test_1')?.status, 'deleted', `${window}: the draft is deleted`);
    assert.ok((await invoiceRow(db, NEW_ID)).deleted_at instanceof Date, window);
  }
});

test('send-invoice refuses 409 while a payment is processing, new or existing, before any Stripe call', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  const job = await insertJob(db, customer, 'mowing');
  const id = await insertInvoice(db, customer, { job_id: job, payment_status: 'processing', stripe_invoice_id: 'in_prev' });
  const before = await invoiceRow(db, id);
  const jobData = { customer_id: customer, job_id: job, service_type: 'mowing', amount: 30 };

  assert.deepEqual(await sendInvoice({ existingInvoiceId: id }), { status: 409, json: PROCESSING }, 'existing');
  assert.deepEqual(await sendInvoice({ invoiceId: id, jobData }), { status: 409, json: PROCESSING }, 'new, retried id');
  assert.deepEqual(await sendInvoice({ invoiceId: NEW_ID, jobData }), { status: 409, json: PROCESSING }, 'new, same job');
  assert.equal(fake.calls.length, 0, 'no Stripe call');
  assert.deepEqual(await invoiceRow(db, id), before);
  assert.equal(await invoiceRow(db, NEW_ID), undefined);
});

test('send-invoice: the Stripe id is not saved on a row that became processing or paid meanwhile', async () => {
  for (const change of ['processing', 'paid'] as const) {
    for (const kind of ['new', 'existing'] as const) {
      const label = `${change}, ${kind}`;
      const { db, fake, sendInvoice, signedWebhook } = await setup();
      const customer = await insertCustomer(db);
      // An existing invoice whose old Stripe invoice was voided, so the send makes a new one.
      const id = kind === 'new' ? NEW_ID : await insertInvoice(db, customer, { total: 30, stripe_invoice_id: 'in_prev' });
      fake.state.stripeInvoiceStatus = 'void';
      fake.state.onInvoiceCreate = async () => {
        const event = piEvent(`payment_intent.${change === 'paid' ? 'succeeded' : 'processing'}`, id, {
          amount: 3000,
          payment_method_types: ['us_bank_account'],
        });
        assert.equal((await signedWebhook(event)).status, 200, label);
      };

      const res = await sendInvoice(kind === 'new' ? newSend(customer) : { existingInvoiceId: id });
      assert.deepEqual(
        res,
        change === 'paid'
          ? { status: 200, json: { error: 'Invoice already paid', alreadyPaid: true, invoiceId: id } }
          : { status: 409, json: PROCESSING },
        label,
      );
      const row = await invoiceRow(db, id);
      assert.equal(row.payment_status, change, label);
      assert.equal(row.stripe_invoice_id, kind === 'new' ? null : 'in_prev', `${label}: the UPDATE did not apply`);
      assert.equal(fake.find('invoices.finalizeInvoice').length, 0, label);
      assert.equal(fake.created.get('in_test_1')?.status, 'deleted', label);
    }
  }
});

test('send-invoice: a send that loses the save to a twin send of the same Stripe invoice leaves that draft alone', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);
  // The twin (same idempotency key, so the same Stripe invoice) saved the id first.
  fake.state.onInvoiceCreate = async (stripeId) => {
    await setRow(db, NEW_ID, { stripe_invoice_id: stripeId });
  };
  assert.deepEqual(await sendInvoice(newSend(customer)), { status: 409, json: CHANGED });
  assert.equal(fake.find('invoices.del').length, 0);
  assert.equal(fake.created.get('in_test_1')?.status, 'draft', 'the twin still finishes it');
});

// alc-dud round 2: the ordering the send's own checks cannot see. record-payment / delete-invoice
// reads the row while it still holds the old Stripe id, the send then saves its new id and passes
// its last check, and only then does the route write. The route's write must not apply.
test('record-payment and delete-invoice that read the old Stripe id, then write after a send passed its last check, change nothing (409)', async () => {
  const expected = {
    'record-payment': 'This invoice changed while the payment was being recorded. Reload and check it.',
    'delete-invoice': 'This invoice changed while it was being deleted. Reload and check it.',
  };
  for (const route of ['record-payment', 'delete-invoice'] as const) {
    const { db, fake, sendInvoice, recordPayment, deleteInvoice } = await setup();
    const customer = await insertCustomer(db);
    // Texted before at a since-voided link, so the resend makes a new Stripe invoice (in_test_1).
    const id = await insertInvoice(db, customer, { total: 30, stripe_invoice_id: 'in_prev' });
    fake.state.stripeInvoiceStatus = 'void';
    const settle = () => (route === 'record-payment' ? recordPayment({ invoiceId: id, paymentMethod: 'cash' }) : deleteInvoice({ invoiceId: id }));

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let pending: Promise<{ status: number; json: any }> | undefined;
    let settled: { status: number; json: any } | undefined;
    fake.state.onInvoiceCreate = async () => {
      // 1. The route reads the row (still in_prev) and asks Stripe about in_prev; that answer is held.
      fake.state.onInvoiceRetrieve = async (stripeId) => {
        if (stripeId === 'in_prev') await held;
      };
      const before = fake.find('invoices.retrieve').length;
      pending = settle();
      for (let i = 0; fake.find('invoices.retrieve').length === before; i++) {
        assert.ok(i < 1000, `${route} reached Stripe`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    // 2. The send saved in_test_1 and passed its last check; now the route finishes and writes.
    fake.state.onFinalize = async () => {
      release();
      settled = await pending;
    };

    const sent = await sendInvoice({ existingInvoiceId: id });
    assert.deepEqual(settled, { status: 409, json: { error: expected[route] } }, route);
    assert.equal(sent.status, 200, route);
    assert.equal(sent.json.stripe_invoice_id, 'in_test_1', route);
    // Never "settled in the app with a payable Stripe invoice": the row is untouched and holds the link.
    const row = await invoiceRow(db, id);
    assert.equal(row.payment_status, 'unpaid', route);
    assert.equal(row.deleted_at, null, route);
    assert.equal(row.stripe_invoice_id, 'in_test_1', route);
    assert.equal(fake.created.get('in_test_1')?.status, 'open', route);

    // The client reloads and tries again: now the new link is voided first.
    fake.state.onInvoiceRetrieve = null;
    const again = await settle();
    assert.equal(again.status, 200, route);
    assert.equal(again.json.stripe_invoice, 'voided', route);
    assert.equal(fake.created.get('in_test_1')?.status, 'void', route);
    const after = await invoiceRow(db, id);
    if (route === 'record-payment') assert.equal(after.payment_method, 'cash');
    else assert.ok(after.deleted_at instanceof Date);
  }
});

test('send-invoice: a Stripe invoice it cannot withdraw after the invoice changed is a 502 that says so', async () => {
  const { db, fake, sendInvoice, recordPayment } = await setup();
  const customer = await insertCustomer(db);
  fake.state.onInvoiceCreate = async () => {
    assert.equal((await recordPayment({ invoiceId: NEW_ID, paymentMethod: 'cash' })).status, 200);
  };
  fake.state.delError = new Error('An error occurred with our connection to Stripe.');
  const errors = mock.method(console, 'error', () => {});
  const warns = mock.method(console, 'warn', () => {});
  const res = await sendInvoice(newSend(customer));
  errors.mock.restore();
  warns.mock.restore();
  assert.deepEqual(res, {
    status: 502,
    json: {
      error:
        'This invoice was paid, deleted or changed while it was being sent, and its Stripe invoice could not be cancelled. Check it in Stripe before the customer pays it.',
    },
  });
  assert.equal(fake.find('invoices.finalizeInvoice').length, 0);
  assert.match(String(errors.mock.calls[0].arguments.join(' ')), /could not withdraw Stripe invoice in_test_1/);
  assert.equal((await invoiceRow(db, NEW_ID)).payment_method, 'cash');
});

// ---------- webhook ----------

const piEvent = (type: string, invoiceId: string | undefined, extra: Record<string, unknown> = {}) => ({
  id: 'evt_1',
  object: 'event',
  type,
  data: {
    object: {
      id: 'pi_test_1',
      object: 'payment_intent',
      amount: 4550,
      metadata: invoiceId ? { invoiceId } : {},
      payment_method_types: ['card'],
      ...extra,
    },
  },
});

test('webhook: missing or bad signature is 400 and changes nothing', async () => {
  const { db, webhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db));
  const payload = JSON.stringify(piEvent('payment_intent.succeeded', invoice));
  const logged = mock.method(console, 'error', () => {});

  assert.deepEqual(await webhook(payload), { status: 400, json: { error: 'Missing stripe-signature header' } });
  const forged = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_wrong' });
  for (const sig of [forged, 't=1,v1=abc', 'garbage']) {
    const res = await webhook(payload, sig);
    assert.equal(res.status, 400, sig);
    assert.match(res.json.error, /^Webhook Error: /, sig);
  }
  // A valid signature over different bytes does not verify.
  const signedOther = Stripe.webhooks.generateTestHeaderString({ payload: payload + ' ', secret: WEBHOOK_SECRET });
  assert.equal((await webhook(payload, signedOther)).status, 400);
  logged.mock.restore();
  assert.equal((await invoiceRow(db, invoice)).payment_status, 'unpaid');
});

test('webhook payment_intent.succeeded marks the invoice paid', async () => {
  const { db, signedWebhook } = await setup();
  const card = await insertInvoice(db, await insertCustomer(db));
  const before = Date.now();
  assert.deepEqual(await signedWebhook(piEvent('payment_intent.succeeded', card)), { status: 200, json: { received: true } });
  const row = await invoiceRow(db, card);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.stripe_payment_status, 'succeeded');
  assert.ok(row.paid_at instanceof Date && row.paid_at.getTime() >= before - 1000);
  assert.equal(row.amount_paid, 45.5);
  assert.equal(row.payment_method, 'credit_card');

  const ach = await insertInvoice(db, await insertCustomer(db), { total: 10 });
  await signedWebhook(piEvent('payment_intent.succeeded', ach, { payment_method_types: ['us_bank_account'], amount: 1000 }));
  const achRow = await invoiceRow(db, ach);
  assert.equal(achRow.payment_method, 'ach');
  assert.equal(achRow.amount_paid, 10);
});

test('webhook processing, payment_failed, checkout.session.completed, unknown and metadata-less events', async () => {
  const { db, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  const a = await insertInvoice(db, customer);
  const b = await insertInvoice(db, customer);
  // alc-a3h: a checkout payment must cover the total, so this invoice's total is the session amount.
  const c = await insertInvoice(db, customer, { total: 25.99 });
  const d = await insertInvoice(db, customer);

  await signedWebhook(piEvent('payment_intent.processing', a));
  assert.deepEqual(
    [(await invoiceRow(db, a)).payment_status, (await invoiceRow(db, a)).stripe_payment_status],
    ['processing', 'processing'],
  );
  await signedWebhook(piEvent('payment_intent.payment_failed', b));
  assert.deepEqual(
    [(await invoiceRow(db, b)).payment_status, (await invoiceRow(db, b)).stripe_payment_status],
    ['failed', 'failed'],
  );

  const session = (invoiceId: string, payment_status: string) => ({
    id: 'evt_2',
    object: 'event',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_1', object: 'checkout.session', metadata: { invoiceId }, payment_status, amount_total: 2599 } },
  });
  await signedWebhook(session(d, 'unpaid'));
  assert.equal((await invoiceRow(db, d)).payment_status, 'unpaid');
  await signedWebhook(session(c, 'paid'));
  const cRow = await invoiceRow(db, c);
  assert.equal(cRow.payment_status, 'paid');
  assert.equal(cRow.amount_paid, 25.99);
  assert.equal(cRow.payment_method, 'credit_card');
  assert.ok(cRow.paid_at instanceof Date);

  const logged = mock.method(console, 'log', () => {});
  assert.deepEqual(await signedWebhook({ id: 'evt_3', object: 'event', type: 'customer.created', data: { object: {} } }), {
    status: 200,
    json: { received: true },
  });
  logged.mock.restore();
  assert.match(String(logged.mock.calls[0].arguments[0]), /Unhandled event type: customer\.created/);
  // No metadata, or an id that is not a uuid: acknowledged, nothing changes.
  assert.equal((await signedWebhook(piEvent('payment_intent.succeeded', undefined))).status, 200);
  assert.equal((await signedWebhook(piEvent('payment_intent.succeeded', 'not-a-uuid'))).status, 200);
  assert.equal((await invoiceRow(db, d)).payment_status, 'unpaid');
});

test('alc-mf0: webhook payment_intent.requires_action for a bank payment stores that it awaits verification, and only that', async () => {
  const { db, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  const bank = { payment_method_types: ['us_bank_account'] };
  const invoice = await insertInvoice(db, customer);
  await db.query(
    `update invoices set stripe_payment_intent_id = 'pi_test_1', stripe_payment_status = 'requires_payment_method' where id = $1`,
    [invoice],
  );
  assert.deepEqual(await signedWebhook(piEvent('payment_intent.requires_action', invoice, bank)), { status: 200, json: { received: true } });
  const row = await invoiceRow(db, invoice);
  assert.equal(row.stripe_payment_status, 'requires_action');
  assert.equal(row.payment_status, 'unpaid');

  // A card needing another step, another intent's event, and a settled invoice change nothing.
  const warned = mock.method(console, 'warn', () => {});
  const card = await insertInvoice(db, customer);
  await signedWebhook(piEvent('payment_intent.requires_action', card));
  assert.equal((await invoiceRow(db, card)).stripe_payment_status, null);
  const other = await insertInvoice(db, customer);
  await db.query(`update invoices set stripe_payment_intent_id = 'pi_new' where id = $1`, [other]);
  await signedWebhook(piEvent('payment_intent.requires_action', other, { ...bank, id: 'pi_old' }));
  assert.equal((await invoiceRow(db, other)).stripe_payment_status, null);
  const paid = await insertInvoice(db, customer, { payment_status: 'paid' });
  await db.query(`update invoices set stripe_payment_status = 'succeeded' where id = $1`, [paid]);
  await signedWebhook(piEvent('payment_intent.requires_action', paid, bank));
  assert.equal((await invoiceRow(db, paid)).stripe_payment_status, 'succeeded');
  // A late requires_action never overwrites a processing or failed state, and the failure that
  // follows verification clears it.
  const late = await insertInvoice(db, customer);
  await signedWebhook(piEvent('payment_intent.processing', late, bank));
  await signedWebhook(piEvent('payment_intent.requires_action', late, bank));
  assert.equal((await invoiceRow(db, late)).stripe_payment_status, 'processing');
  warned.mock.restore();
  await signedWebhook(piEvent('payment_intent.payment_failed', invoice, bank));
  const failed = await invoiceRow(db, invoice);
  assert.deepEqual([failed.payment_status, failed.stripe_payment_status], ['failed', 'failed']);
});

test('alc-mf0: a canceled bank payment clears the awaiting-verification state, only for its own intent', async () => {
  const { db, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  const bank = { payment_method_types: ['us_bank_account'] };
  const invoice = await insertInvoice(db, customer);
  await db.query(`update invoices set stripe_payment_intent_id = 'pi_test_1', stripe_payment_status = 'requires_payment_method' where id = $1`, [invoice]);
  await signedWebhook(piEvent('payment_intent.requires_action', invoice, bank));
  assert.equal((await invoiceRow(db, invoice)).stripe_payment_status, 'requires_action');

  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(piEvent('payment_intent.canceled', invoice, { ...bank, id: 'pi_old' }));
  assert.equal((await invoiceRow(db, invoice)).stripe_payment_status, 'requires_action');
  warned.mock.restore();
  assert.deepEqual(await signedWebhook(piEvent('payment_intent.canceled', invoice, bank)), { status: 200, json: { received: true } });
  const row = await invoiceRow(db, invoice);
  assert.deepEqual([row.payment_status, row.stripe_payment_status], ['unpaid', 'canceled']);
});

test('webhook: a late processing or failed event never pulls a paid invoice back', async () => {
  const { db, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  // Stored intent (the create-payment-intent flow) and no stored intent (e.g. legacy rows).
  const stored = await insertInvoice(db, customer);
  await db.query(`update invoices set stripe_payment_intent_id = 'pi_test_1' where id = $1`, [stored]);
  const legacy = await insertInvoice(db, customer);
  const warned = mock.method(console, 'warn', () => {});

  for (const invoice of [stored, legacy]) {
    await signedWebhook(piEvent('payment_intent.processing', invoice));
    assert.equal((await invoiceRow(db, invoice)).payment_status, 'processing');
    await signedWebhook(piEvent('payment_intent.succeeded', invoice));
    const paid = await invoiceRow(db, invoice);
    assert.equal(paid.payment_status, 'paid');
    for (const type of ['payment_intent.processing', 'payment_intent.payment_failed']) {
      assert.deepEqual(await signedWebhook(piEvent(type, invoice)), { status: 200, json: { received: true } }, type);
      const row = await invoiceRow(db, invoice);
      assert.equal(row.payment_status, 'paid', type);
      assert.equal(row.stripe_payment_status, 'succeeded', type);
      assert.equal(row.paid_at.getTime(), paid.paid_at.getTime(), type);
      assert.equal(row.stripe_payment_intent_id, 'pi_test_1', type);
    }
  }
  warned.mock.restore();
  assert.equal(warned.mock.callCount(), 4);
});

test("webhook: another PaymentIntent's processing/failed events do not change the invoice", async () => {
  const { db, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db));
  await db.query(`update invoices set stripe_payment_intent_id = 'pi_new' where id = $1`, [invoice]);

  const warned = mock.method(console, 'warn', () => {});
  for (const type of ['payment_intent.payment_failed', 'payment_intent.processing']) {
    assert.equal((await signedWebhook(piEvent(type, invoice, { id: 'pi_old' }))).status, 200, type);
    const row = await invoiceRow(db, invoice);
    assert.equal(row.payment_status, 'unpaid', type);
    assert.equal(row.stripe_payment_status, null, type);
    assert.equal(row.stripe_payment_intent_id, 'pi_new', type);
  }
  warned.mock.restore();
  // One line per 0-row event: type, invoice id and intent id only, no amounts.
  const lines = warned.mock.calls.map((c) => c.arguments);
  assert.deepEqual(
    lines,
    ['payment_intent.payment_failed', 'payment_intent.processing'].map((type) => [
      `stripe webhook ${type} updated no invoice (invoice ${invoice}, payment intent pi_old)`,
    ]),
  );
  for (const amount of ['4550', '45.5']) assert.ok(!JSON.stringify(lines).includes(amount), amount);

  await signedWebhook(piEvent('payment_intent.payment_failed', invoice, { id: 'pi_new' }));
  assert.equal((await invoiceRow(db, invoice)).payment_status, 'failed');
});

test('webhook: succeeded for an older PaymentIntent still marks the invoice paid and records that intent', async () => {
  const { db, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db));
  await db.query(
    `update invoices set stripe_payment_intent_id = 'pi_new', payment_status = 'failed', stripe_payment_status = 'failed' where id = $1`,
    [invoice],
  );
  const warned = mock.method(console, 'warn', () => {});
  const res = await signedWebhook(piEvent('payment_intent.succeeded', invoice, { id: 'pi_old', amount: 4550 }));
  warned.mock.restore();
  assert.deepEqual(res, { status: 200, json: { received: true } });
  assert.equal(warned.mock.callCount(), 0);
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.stripe_payment_status, 'succeeded');
  assert.equal(row.stripe_payment_intent_id, 'pi_old');
  assert.equal(row.amount_paid, 45.5);
  assert.equal(row.payment_method, 'credit_card');
  assert.ok(row.paid_at instanceof Date);

  // Unknown invoice: the 0-row line is logged for succeeded too.
  const warned2 = mock.method(console, 'warn', () => {});
  await signedWebhook(piEvent('payment_intent.succeeded', NEW_ID, { id: 'pi_x' }));
  warned2.mock.restore();
  assert.deepEqual(warned2.mock.calls.map((c) => c.arguments), [
    [`stripe webhook payment_intent.succeeded updated no invoice (invoice ${NEW_ID}, payment intent pi_x)`],
  ]);
});

test('webhook: a succeeded payment below the invoice total leaves it unpaid and logs one line', async () => {
  const { db, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  const invoice = await insertInvoice(db, customer, { total: 45.5 });

  const warned = mock.method(console, 'warn', () => {});
  // amount_received wins over amount; 4549 < 4550.
  await signedWebhook(piEvent('payment_intent.succeeded', invoice, { id: 'pi_short', amount: 4550, amount_received: 4549 }));
  const short = await invoiceRow(db, invoice);
  // No amount_received: amount is used.
  await signedWebhook(piEvent('payment_intent.succeeded', invoice, { id: 'pi_short2', amount: 100 }));
  warned.mock.restore();

  assert.equal(short.payment_status, 'unpaid');
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'unpaid');
  assert.equal(row.stripe_payment_status, null);
  assert.equal(row.stripe_payment_intent_id, null);
  assert.equal(row.paid_at, null);
  assert.deepEqual(warned.mock.calls.map((c) => c.arguments), [
    [`succeeded payment below invoice total (payment_intent.succeeded, invoice ${invoice}, payment intent pi_short)`],
    [`succeeded payment below invoice total (payment_intent.succeeded, invoice ${invoice}, payment intent pi_short2)`],
  ]);

  // Exactly the total (amount_received) pays it.
  await signedWebhook(piEvent('payment_intent.succeeded', invoice, { id: 'pi_full', amount: 4550, amount_received: 4550 }));
  assert.equal((await invoiceRow(db, invoice)).payment_status, 'paid');
});

test('webhook: a second succeeded intent on a paid invoice is a review line; the same one re-delivered is a no-op', async () => {
  const { db, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db));
  await signedWebhook(piEvent('payment_intent.succeeded', invoice, { id: 'pi_first' }));
  const paid = await invoiceRow(db, invoice);
  assert.equal(paid.payment_status, 'paid');
  assert.equal(paid.stripe_payment_intent_id, 'pi_first');

  const warned = mock.method(console, 'warn', () => {});
  const redelivered = await signedWebhook(piEvent('payment_intent.succeeded', invoice, { id: 'pi_first' }));
  const afterRedelivery = warned.mock.callCount();
  const duplicate = await signedWebhook(
    piEvent('payment_intent.succeeded', invoice, { id: 'pi_second', payment_method_types: ['us_bank_account'], amount: 9999 }),
  );
  warned.mock.restore();

  assert.deepEqual(redelivered, { status: 200, json: { received: true } });
  assert.equal(afterRedelivery, 0);
  assert.deepEqual(duplicate, { status: 200, json: { received: true } });
  assert.deepEqual(warned.mock.calls.map((c) => c.arguments), [
    [`possible duplicate payment, review for refund (invoice ${invoice}, stored payment intent pi_first, event payment intent pi_second)`],
  ]);
  const row = await invoiceRow(db, invoice);
  assert.equal(row.stripe_payment_intent_id, 'pi_first');
  assert.equal(row.payment_method, 'credit_card');
  assert.equal(row.amount_paid, 45.5);
  assert.equal(row.paid_at.getTime(), paid.paid_at.getTime());
});

test('webhook: a failed DB write is 500 so Stripe retries, logged without body or secrets', async () => {
  const { db, signedWebhook } = await setup({ failInvoiceUpdates: true });
  const invoice = await insertInvoice(db, await insertCustomer(db));
  const event = piEvent('payment_intent.succeeded', invoice, { description: 'PRIVATE-BODY-MARKER' });
  const logged = mock.method(console, 'error', () => {});
  const res = await signedWebhook(event);
  logged.mock.restore();
  assert.equal(res.status, 500);
  assert.deepEqual(res.json, { error: { code: 'INTERNAL', message: 'Internal server error' } });
  assert.equal((await invoiceRow(db, invoice)).payment_status, 'unpaid');
  assert.ok(logged.mock.callCount() >= 1);
  const text = logged.mock.calls
    .flatMap((c) => c.arguments)
    .map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a)))
    .join(' ');
  for (const leak of ['PRIVATE-BODY-MARKER', invoice, WEBHOOK_SECRET, 'sk_test_x', 'v1=']) {
    assert.ok(!text.includes(leak), leak);
  }
});

test('webhook invoice.paid cross-checks the Stripe invoice id and derives the payment method', async () => {
  const { db, fake, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  const inv = await insertInvoice(db, customer, { stripe_invoice_id: 'in_live', total: 80 });
  const event = (appInvoiceId: string, stripeId: string, extra: Record<string, unknown> = {}) => ({
    id: 'evt_4',
    object: 'event',
    type: 'invoice.paid',
    data: {
      object: {
        id: stripeId,
        object: 'invoice',
        metadata: { app_invoice_id: appInvoiceId },
        amount_paid: 8000,
        payment_intent: 'pi_inv_1',
        status_transitions: { paid_at: 1_764_547_200 },
        ...extra,
      },
    },
  });

  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(event(inv, 'in_spoofed'));
  warned.mock.restore();
  assert.equal(warned.mock.callCount(), 1);
  assert.equal((await invoiceRow(db, inv)).payment_status, 'unpaid');
  assert.equal(fake.find('paymentIntents.retrieve').length, 0);

  fake.state.piTypes = ['us_bank_account'];
  assert.deepEqual(await signedWebhook(event(inv, 'in_live')), { status: 200, json: { received: true } });
  assert.deepEqual(fake.find('paymentIntents.retrieve').map((c) => c.args[0]), ['pi_inv_1']);
  const row = await invoiceRow(db, inv);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.stripe_payment_status, 'succeeded');
  assert.equal(row.paid_at.toISOString(), new Date(1_764_547_200 * 1000).toISOString());
  assert.equal(row.amount_paid, 80);
  assert.equal(row.payment_method, 'ach');
  assert.equal(row.stripe_payment_intent_id, 'pi_inv_1');

  // No payment intent on the invoice: credit_card, intent id cleared, paid_at defaults to now.
  const other = await insertInvoice(db, customer, { stripe_invoice_id: 'in_two' });
  await signedWebhook(event(other, 'in_two', { payment_intent: null, status_transitions: {} }));
  const otherRow = await invoiceRow(db, other);
  assert.equal(otherRow.payment_method, 'credit_card');
  assert.equal(otherRow.stripe_payment_intent_id, null);
  assert.ok(otherRow.paid_at instanceof Date);
});

// ---------- alc-a3h: record-payment and delete-invoice void the texted Stripe invoice first ----------

const VOID_FAILED = 'Could not cancel the payment link texted for this invoice, so nothing was changed. Please try again.';

async function setRow(db: TestDb, id: string, set: Record<string, unknown>) {
  const keys = Object.keys(set);
  await db.query(`update invoices set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [
    id,
    ...keys.map((k) => set[k]),
  ]);
}

test('record-payment: cash voids the open Stripe invoice first, then records the payment', async () => {
  const fixed = new Date('2026-12-02T15:00:00Z');
  const { db, fake, recordPayment } = await setup({ now: fixed });
  const invoice = await insertInvoice(db, await insertCustomer(db), { total: 80, stripe_invoice_id: 'in_open', stripe_invoice_url: HOSTED });
  // While Stripe is voiding, the app row is still untouched: the void comes first.
  let atVoid: Record<string, any> | undefined;
  fake.state.onVoid = async () => {
    atVoid = await invoiceRow(db, invoice);
  };

  const res = await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' });
  assert.deepEqual(res, { status: 200, json: { success: true, invoiceId: invoice, stripe_invoice: 'voided' } });
  assert.deepEqual(
    fake.calls.map((c) => [c.method, c.args[0]]),
    [
      ['invoices.retrieve', 'in_open'],
      ['invoices.voidInvoice', 'in_open'],
    ],
  );
  assert.equal(atVoid?.payment_status, 'unpaid');
  assert.equal(atVoid?.payment_method, null);
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.payment_method, 'cash');
  assert.equal(row.amount_paid, 80);
  assert.equal(row.paid_at.toISOString(), fixed.toISOString());
  assert.equal(row.stripe_invoice_id, 'in_open');
});

test('record-payment: check on an uncollectible Stripe invoice voids it too (it is still payable)', async () => {
  const { db, fake, recordPayment } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { stripe_invoice_id: 'in_unc' });
  fake.state.stripeInvoiceStatus = 'uncollectible';
  assert.equal((await recordPayment({ invoiceId: invoice, paymentMethod: 'check' })).status, 200);
  assert.deepEqual(fake.find('invoices.voidInvoice').map((c) => c.args[0]), ['in_unc']);
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.payment_method, 'check');
});

test('record-payment: when the Stripe void fails, the invoice row is unchanged and the client gets an error', async () => {
  const { db, fake, recordPayment } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { stripe_invoice_id: 'in_open' });
  await setRow(db, invoice, { payment_status: 'failed', stripe_payment_status: 'failed' });
  const before = await invoiceRow(db, invoice);

  for (const failure of ['void', 'retrieve']) {
    fake.state.voidError = failure === 'void' ? Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' }) : null;
    fake.state.stripeInvoiceRetrieveError = failure === 'retrieve' ? new Error('Stripe is down') : null;
    const errors = mock.method(console, 'error', () => {});
    const res = await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' });
    errors.mock.restore();
    assert.deepEqual(res, { status: 502, json: { error: VOID_FAILED } }, failure);
    assert.deepEqual(await invoiceRow(db, invoice), before, failure);
    // Logged by ids and Stripe's message only.
    assert.equal(errors.mock.callCount(), 1, failure);
    assert.match(String(errors.mock.calls[0].arguments.join(' ')), new RegExp(`invoice ${invoice}`), failure);
  }
});

test('record-payment: a Stripe invoice the customer already paid is 409 and nothing is recorded', async () => {
  const { db, fake, recordPayment } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { stripe_invoice_id: 'in_paid' });
  fake.state.stripeInvoiceStatus = 'paid';
  const before = await invoiceRow(db, invoice);
  const res = await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' });
  assert.deepEqual(res, {
    status: 409,
    json: { error: 'The customer already paid this invoice through the texted payment link. Nothing was recorded.' },
  });
  assert.equal(fake.find('invoices.voidInvoice').length, 0);
  assert.deepEqual(await invoiceRow(db, invoice), before);
});

test('record-payment: already void, draft, unknown to Stripe, or no Stripe invoice: records without voiding', async () => {
  const { db, fake, recordPayment } = await setup();
  const customer = await insertCustomer(db);
  // alc-dud: a draft (a send still in flight) is deleted, so that send cannot finalize it afterwards.
  for (const status of ['void', 'draft']) {
    fake.state.stripeInvoiceStatus = status;
    const invoice = await insertInvoice(db, customer, { stripe_invoice_id: `in_${status}` });
    assert.equal((await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' })).json.stripe_invoice, status === 'void' ? 'already_void' : 'draft_deleted');
    assert.equal((await invoiceRow(db, invoice)).payment_status, 'paid', status);
  }
  assert.deepEqual(fake.find('invoices.del').map((c) => c.args[0]), ['in_draft']);
  fake.state.stripeInvoiceRetrieveError = Object.assign(new Error('No such invoice'), { code: 'resource_missing' });
  const missing = await insertInvoice(db, customer, { stripe_invoice_id: 'in_other_mode' });
  const warned = mock.method(console, 'warn', () => {});
  assert.equal((await recordPayment({ invoiceId: missing, paymentMethod: 'check' })).json.stripe_invoice, 'missing');
  warned.mock.restore();
  assert.equal(warned.mock.callCount(), 1);
  assert.equal((await invoiceRow(db, missing)).payment_status, 'paid');
  assert.equal(fake.find('invoices.voidInvoice').length, 0);

  const calls = fake.calls.length;
  const plain = await insertInvoice(db, customer);
  assert.deepEqual((await recordPayment({ invoiceId: plain, paymentMethod: 'credit_card' })).json, {
    success: true,
    invoiceId: plain,
    stripe_invoice: 'none',
  });
  assert.equal(fake.calls.length, calls);
  assert.equal((await invoiceRow(db, plain)).payment_method, 'credit_card');
});

test('record-payment without Stripe configured still records an invoice that was never texted', async () => {
  const { db, recordPayment } = await setup({ stripe: false });
  const customer = await insertCustomer(db);
  const plain = await insertInvoice(db, customer);
  assert.equal((await recordPayment({ invoiceId: plain, paymentMethod: 'cash' })).status, 200);
  assert.equal((await invoiceRow(db, plain)).payment_status, 'paid');
  // A texted invoice cannot be settled without Stripe to void its link.
  const texted = await insertInvoice(db, customer, { stripe_invoice_id: 'in_open' });
  const res = await recordPayment({ invoiceId: texted, paymentMethod: 'cash' });
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, 'STRIPE_UNCONFIGURED');
  assert.equal((await invoiceRow(db, texted)).payment_status, 'unpaid');
});

test('record-payment input and state errors change nothing and never call Stripe', async () => {
  const { db, fake, recordPayment } = await setup();
  const customer = await insertCustomer(db);
  const unpaid = await insertInvoice(db, customer, { stripe_invoice_id: 'in_open' });
  for (const paymentMethod of [undefined, 'bitcoin', 'paid']) {
    assert.deepEqual(await recordPayment({ invoiceId: unpaid, paymentMethod }), {
      status: 400,
      json: { error: 'paymentMethod must be cash, check, ach or credit_card' },
    });
  }
  assert.deepEqual(await recordPayment({ paymentMethod: 'cash' }), { status: 400, json: { error: 'invoiceId is required' } });
  for (const invoiceId of [NEW_ID, 'not-a-uuid']) {
    assert.deepEqual(await recordPayment({ invoiceId, paymentMethod: 'cash' }), { status: 404, json: { error: 'Invoice not found' } });
  }
  const deleted = await insertInvoice(db, customer, { stripe_invoice_id: 'in_open' });
  await setRow(db, deleted, { deleted_at: new Date().toISOString() });
  assert.deepEqual(await recordPayment({ invoiceId: deleted, paymentMethod: 'cash' }), { status: 404, json: { error: 'Invoice not found' } });

  const expected: Record<string, [number, string]> = {
    paid: [400, 'Invoice already paid'],
    processing: [409, 'A payment for this invoice is already processing'],
    refunded: [409, 'Invoice was refunded'],
  };
  for (const [status, [code, error]] of Object.entries(expected)) {
    const invoice = await insertInvoice(db, customer, { payment_status: status, stripe_invoice_id: 'in_open' });
    const before = await invoiceRow(db, invoice);
    assert.deepEqual(await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' }), { status: code, json: { error } }, status);
    assert.deepEqual(await invoiceRow(db, invoice), before, status);
  }
  assert.equal(fake.calls.length, 0);
  assert.equal((await invoiceRow(db, unpaid)).payment_status, 'unpaid');
});

test('record-payment: the invoice paid by the webhook during the void is 409 and keeps the webhook record', async () => {
  const { db, fake, recordPayment } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { stripe_invoice_id: 'in_open' });
  fake.state.onVoid = async () => {
    await setRow(db, invoice, { payment_status: 'paid', payment_method: 'ach', stripe_payment_status: 'succeeded' });
  };
  assert.deepEqual(await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' }), {
    status: 409,
    json: { error: 'This invoice changed while the payment was being recorded. Reload and check it.' },
  });
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_method, 'ach');
});

// ---------- alc-yk8 round 2: record-payment and a card or bank payment taken in the app ----------
// Stripe can be further along than the webhook has told the invoice: the popup closed mid-charge, the
// page was reloaded, or a bank account waits days on microdeposits. Cash recorded then would be a
// second payment, so the stored PaymentIntent is asked first.

const IN_APP_PAID = 'Stripe has already taken a card or bank payment for this invoice. It changes to Paid when Stripe confirms it. Nothing was recorded.';
const IN_APP_PENDING = 'A card or bank payment for this invoice is still going through Stripe. Nothing was recorded.';
// alc-mf0: a bank payment awaiting verification says what Stacey can do about cash.
const IN_APP_VERIFY =
  'A bank payment for this invoice is waiting for the customer to verify their bank account. Wait for them to verify it, or cancel the pending payment in the Stripe dashboard before recording cash (this app cannot cancel it). Nothing was recorded.';
const IN_APP_CARD_STEP =
  'A card payment for this invoice is waiting for the customer to finish confirming it with their card issuer. Wait for them, or cancel the pending payment in the Stripe dashboard before recording cash (this app cannot cancel it). Nothing was recorded.';
const IN_APP_UNKNOWN = 'Could not check the card or bank payment taken for this invoice with Stripe, so nothing was recorded. Please try again.';

test('alc-yk8: record-payment refuses while the stored payment intent is processing, awaiting verification or succeeded (409, nothing changed, no void)', async () => {
  const { db, fake, recordPayment } = await setup();
  const customer = await insertCustomer(db);
  const expected: Record<string, string> = { processing: IN_APP_PENDING, requires_action: IN_APP_VERIFY, succeeded: IN_APP_PAID };
  for (const [piStatus, error] of Object.entries(expected)) {
    for (const payment_status of ['unpaid', 'failed']) {
      const invoice = await insertInvoice(db, customer, { payment_status, stripe_invoice_id: 'in_open' });
      await setRow(db, invoice, { stripe_payment_intent_id: 'pi_app', stripe_payment_status: 'requires_payment_method' });
      const before = await invoiceRow(db, invoice);
      fake.calls.length = 0;
      fake.state.piStatus = piStatus;
      fake.state.piTypes = piStatus === 'requires_action' ? ['us_bank_account'] : ['card'];
      assert.deepEqual(await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' }), { status: 409, json: { error } }, `${piStatus}/${payment_status}`);
      assert.deepEqual(await invoiceRow(db, invoice), before, `${piStatus}/${payment_status}`);
      // Asked Stripe about the intent, and left the texted link alone.
      assert.deepEqual(fake.calls.map((c) => [c.method, c.args[0]]), [['paymentIntents.retrieve', 'pi_app']]);
    }
  }
});

test('alc-mf0: record-payment 409 for a card awaiting another step uses card wording, not bank wording', async () => {
  const { db, fake, recordPayment } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db));
  await setRow(db, invoice, { stripe_payment_intent_id: 'pi_app', stripe_payment_status: 'requires_payment_method' });
  fake.state.piStatus = 'requires_action';
  fake.state.piTypes = ['card'];
  assert.deepEqual(await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' }), { status: 409, json: { error: IN_APP_CARD_STEP } });
});

test('alc-yk8: record-payment records cash when the stored intent never took money, or Stripe does not know it', async () => {
  const { db, fake, recordPayment } = await setup();
  const customer = await insertCustomer(db);
  for (const piStatus of ['requires_payment_method', 'requires_confirmation', 'canceled', 'unknown to Stripe']) {
    const invoice = await insertInvoice(db, customer, { payment_status: 'failed' });
    await setRow(db, invoice, { stripe_payment_intent_id: 'pi_old', stripe_payment_status: 'failed' });
    fake.state.piStatus = piStatus;
    fake.state.retrieveError =
      piStatus === 'unknown to Stripe' ? Object.assign(new Error("No such payment_intent: 'pi_old'"), { code: 'resource_missing' }) : null;
    const res = await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' });
    assert.equal(res.status, 200, piStatus);
    const row = await invoiceRow(db, invoice);
    assert.equal(row.payment_status, 'paid', piStatus);
    assert.equal(row.payment_method, 'cash', piStatus);
  }
  // An invoice with no in-app payment never asks Stripe about intents.
  fake.calls.length = 0;
  fake.state.retrieveError = null;
  const plain = await insertInvoice(db, customer);
  assert.equal((await recordPayment({ invoiceId: plain, paymentMethod: 'check' })).status, 200);
  assert.deepEqual(fake.find('paymentIntents.retrieve'), []);
});

test('alc-yk8: record-payment fails closed when Stripe cannot say what the stored intent did (502, nothing changed)', async () => {
  const { db, fake, recordPayment } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db));
  await setRow(db, invoice, { stripe_payment_intent_id: 'pi_app', stripe_payment_status: 'requires_payment_method' });
  const before = await invoiceRow(db, invoice);
  fake.state.retrieveError = Object.assign(new Error('Stripe is down'), { type: 'StripeConnectionError' });
  assert.deepEqual(await recordPayment({ invoiceId: invoice, paymentMethod: 'cash' }), { status: 502, json: { error: IN_APP_UNKNOWN } });
  assert.deepEqual(await invoiceRow(db, invoice), before);
});

test('delete-invoice: voids the open Stripe invoice first, then soft-deletes the row', async () => {
  const { db, fake, deleteInvoice } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { stripe_invoice_id: 'in_open' });
  let atVoid: Record<string, any> | undefined;
  fake.state.onVoid = async () => {
    atVoid = await invoiceRow(db, invoice);
  };
  assert.deepEqual(await deleteInvoice({ invoiceId: invoice }), {
    status: 200,
    json: { success: true, invoiceId: invoice, stripe_invoice: 'voided' },
  });
  assert.deepEqual(fake.calls.map((c) => c.method), ['invoices.retrieve', 'invoices.voidInvoice']);
  assert.equal(atVoid?.deleted_at, null);
  const row = await invoiceRow(db, invoice);
  assert.ok(row.deleted_at instanceof Date);
  assert.equal(row.payment_status, 'unpaid');

  // Deleting again is a no-op success; Stripe is not called again.
  assert.equal((await deleteInvoice({ invoiceId: invoice })).status, 200);
  assert.equal(fake.calls.length, 2);
});

test('delete-invoice: a failed Stripe void leaves the row undeleted and returns the error', async () => {
  const { db, fake, deleteInvoice } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { stripe_invoice_id: 'in_open' });
  fake.state.voidError = new Error('An error occurred with our connection to Stripe.');
  const errors = mock.method(console, 'error', () => {});
  const res = await deleteInvoice({ invoiceId: invoice });
  errors.mock.restore();
  assert.deepEqual(res, { status: 502, json: { error: VOID_FAILED } });
  assert.equal((await invoiceRow(db, invoice)).deleted_at, null);
});

test('delete-invoice: an unpaid invoice the customer paid in Stripe is not deleted; a recorded one is', async () => {
  const { db, fake, deleteInvoice } = await setup();
  const customer = await insertCustomer(db);
  fake.state.stripeInvoiceStatus = 'paid';
  const unrecorded = await insertInvoice(db, customer, { stripe_invoice_id: 'in_paid' });
  assert.deepEqual(await deleteInvoice({ invoiceId: unrecorded }), {
    status: 409,
    json: { error: 'The customer already paid this invoice through the texted payment link, so it was not deleted.' },
  });
  assert.equal((await invoiceRow(db, unrecorded)).deleted_at, null);

  const recorded = await insertInvoice(db, customer, { stripe_invoice_id: 'in_paid', payment_status: 'paid' });
  assert.equal((await deleteInvoice({ invoiceId: recorded })).json.stripe_invoice, 'paid');
  assert.ok((await invoiceRow(db, recorded)).deleted_at instanceof Date);
  assert.equal(fake.find('invoices.voidInvoice').length, 0);

  const plain = await insertInvoice(db, customer);
  const calls = fake.calls.length;
  assert.equal((await deleteInvoice({ invoiceId: plain })).json.stripe_invoice, 'none');
  assert.equal(fake.calls.length, calls);
  assert.deepEqual(await deleteInvoice({ invoiceId: NEW_ID }), { status: 404, json: { error: 'Invoice not found' } });
  assert.deepEqual(await deleteInvoice({}), { status: 400, json: { error: 'invoiceId is required' } });
});

// ---------- alc-a3h: a Stripe payment never overwrites a settled invoice ----------

const invoicePaidEvent = (appInvoiceId: string, stripeId: string, extra: Record<string, unknown> = {}) => ({
  id: 'evt_paid',
  object: 'event',
  type: 'invoice.paid',
  data: {
    object: {
      id: stripeId,
      object: 'invoice',
      metadata: { app_invoice_id: appInvoiceId },
      amount_paid: 8000,
      payment_intent: 'pi_texted',
      status_transitions: { paid_at: 1_764_547_200 },
      ...extra,
    },
  },
});

const checkoutEvent = (invoiceId: string, extra: Record<string, unknown> = {}) => ({
  id: 'evt_cs',
  object: 'event',
  type: 'checkout.session.completed',
  data: {
    object: { id: 'cs_dup', object: 'checkout.session', metadata: { invoiceId }, payment_status: 'paid', amount_total: 8000, ...extra },
  },
});

const PAID_AT = '2026-11-28T15:00:00.000Z';

async function paidByCash(db: TestDb, customer: string, stripeInvoiceId: string) {
  const invoice = await insertInvoice(db, customer, { total: 80, stripe_invoice_id: stripeInvoiceId });
  await setRow(db, invoice, { payment_status: 'paid', payment_method: 'cash', amount_paid: 80, paid_at: PAID_AT });
  return invoice;
}

test('webhook invoice.paid on a cash-paid invoice keeps cash and flags paid twice (a)', async () => {
  const { db, signedWebhook } = await setup();
  const invoice = await paidByCash(db, await insertCustomer(db), 'in_texted');
  const warned = mock.method(console, 'warn', () => {});
  assert.deepEqual(await signedWebhook(invoicePaidEvent(invoice, 'in_texted')), { status: 200, json: { received: true } });
  // Stripe re-delivers the same event: one note line, one more log line, nothing else changes.
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted'));
  warned.mock.restore();

  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.payment_method, 'cash');
  assert.equal(row.amount_paid, 80);
  assert.equal(row.paid_at.toISOString(), PAID_AT);
  assert.equal(row.stripe_payment_intent_id, null);
  assert.equal(row.stripe_payment_status, null);
  assert.equal(row.payment_conflict, 'paid_twice');
  assert.match(row.payment_conflict_note, /Stripe invoice in_texted paid \$80\.00 by card, but this invoice was already paid by cash\. Refund needed\./);
  assert.equal(row.payment_conflict_note.split('\n').length, 1);
  assert.deepEqual(warned.mock.calls[0].arguments, [
    `possible duplicate payment, review for refund (invoice.paid, invoice ${invoice}, in_texted)`,
  ]);
});

test('webhook invoice.paid on a refunded invoice keeps it refunded and flags it (b)', async () => {
  const { db, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { total: 80, stripe_invoice_id: 'in_texted', payment_status: 'refunded' });
  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted'));
  warned.mock.restore();
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'refunded');
  assert.equal(row.payment_method, null);
  assert.equal(row.paid_at, null);
  assert.equal(row.payment_conflict, 'paid_twice');
  assert.match(row.payment_conflict_note, /but this invoice was already refunded\. Refund needed\./);
  assert.equal(warned.mock.callCount(), 1);
});

test('webhook invoice.paid below the invoice total does not mark it paid (c)', async () => {
  const { db, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { total: 80, stripe_invoice_id: 'in_texted' });
  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted', { amount_paid: 7999 }));
  warned.mock.restore();
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'unpaid');
  assert.equal(row.paid_at, null);
  assert.equal(row.payment_method, null);
  // alc-dfl: what Stripe collected is recorded, so the rest can be taken in cash and add up.
  assert.equal(Number(row.amount_paid), 79.99);
  assert.equal(row.payment_conflict, 'underpaid');
  assert.match(row.payment_conflict_note, /Stripe invoice in_texted paid \$79\.99, less than the \$80\.00 total\. Not marked paid; review needed\./);
  assert.deepEqual(warned.mock.calls.map((c) => c.arguments), [
    [`stripe payment below invoice total (invoice.paid, invoice ${invoice}, in_texted)`],
  ]);
});

test('webhook invoice.paid: a second card payment or a deleted invoice is flagged; the same payment re-delivered is not', async () => {
  const { db, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  // Paid in the app by card (pi_app), then the texted link was paid too (pi_texted).
  const card = await insertInvoice(db, customer, { total: 80, stripe_invoice_id: 'in_card' });
  await setRow(db, card, {
    payment_status: 'paid',
    payment_method: 'credit_card',
    stripe_payment_status: 'succeeded',
    stripe_payment_intent_id: 'pi_app',
    paid_at: PAID_AT,
    amount_paid: 80,
  });
  const deleted = await insertInvoice(db, customer, { total: 80, stripe_invoice_id: 'in_deleted' });
  await setRow(db, deleted, { deleted_at: PAID_AT });
  const normal = await insertInvoice(db, customer, { total: 80, stripe_invoice_id: 'in_normal' });

  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(invoicePaidEvent(card, 'in_card'));
  await signedWebhook(invoicePaidEvent(deleted, 'in_deleted'));
  await signedWebhook(invoicePaidEvent(normal, 'in_normal'));
  const paidOnce = await invoiceRow(db, normal);
  await signedWebhook(invoicePaidEvent(normal, 'in_normal'));
  warned.mock.restore();

  const cardRow = await invoiceRow(db, card);
  assert.equal(cardRow.stripe_payment_intent_id, 'pi_app');
  assert.equal(cardRow.payment_conflict, 'paid_twice');
  assert.match(cardRow.payment_conflict_note, /already paid by card/);
  const deletedRow = await invoiceRow(db, deleted);
  assert.equal(deletedRow.payment_status, 'unpaid');
  assert.equal(deletedRow.payment_conflict, 'paid_twice');
  assert.match(deletedRow.payment_conflict_note, /but this invoice was deleted in the app\. Refund needed\./);

  const normalRow = await invoiceRow(db, normal);
  assert.equal(normalRow.payment_status, 'paid');
  assert.equal(normalRow.payment_conflict, null);
  assert.equal(normalRow.paid_at.getTime(), paidOnce.paid_at.getTime());
  assert.equal(warned.mock.callCount(), 2);
});

test('webhook checkout.session.completed: cash-paid kept and flagged, refunded kept and flagged, short not paid (d)', async () => {
  const { db, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  const cash = await paidByCash(db, customer, 'in_x');
  const refunded = await insertInvoice(db, customer, { total: 80, payment_status: 'refunded' });
  const short = await insertInvoice(db, customer, { total: 80 });
  const ok = await insertInvoice(db, customer, { total: 80 });

  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(checkoutEvent(cash));
  await signedWebhook(checkoutEvent(refunded));
  await signedWebhook(checkoutEvent(short, { amount_total: 7999 }));
  await signedWebhook(checkoutEvent(ok, { payment_intent: 'pi_cs' }));
  await signedWebhook(checkoutEvent(ok, { payment_intent: 'pi_cs' }));
  warned.mock.restore();

  const cashRow = await invoiceRow(db, cash);
  assert.equal(cashRow.payment_status, 'paid');
  assert.equal(cashRow.payment_method, 'cash');
  assert.equal(cashRow.paid_at.toISOString(), PAID_AT);
  assert.equal(cashRow.payment_conflict, 'paid_twice');
  assert.match(cashRow.payment_conflict_note, /Checkout session cs_dup paid \$80\.00 by card, but this invoice was already paid by cash\. Refund needed\./);

  const refundedRow = await invoiceRow(db, refunded);
  assert.equal(refundedRow.payment_status, 'refunded');
  assert.equal(refundedRow.payment_conflict, 'paid_twice');

  const shortRow = await invoiceRow(db, short);
  assert.equal(shortRow.payment_status, 'unpaid');
  assert.equal(shortRow.payment_conflict, 'underpaid');

  const okRow = await invoiceRow(db, ok);
  assert.equal(okRow.payment_status, 'paid');
  assert.equal(okRow.stripe_payment_intent_id, 'pi_cs');
  assert.equal(okRow.payment_conflict, null);
  assert.deepEqual(warned.mock.calls.map((c) => c.arguments), [
    [`possible duplicate payment, review for refund (checkout.session.completed, invoice ${cash}, cs_dup)`],
    [`possible duplicate payment, review for refund (checkout.session.completed, invoice ${refunded}, cs_dup)`],
    [`stripe payment below invoice total (checkout.session.completed, invoice ${short}, cs_dup)`],
  ]);
});

test('webhook payment_intent.succeeded: a refunded or cash-paid invoice is kept and flagged paid twice', async () => {
  const { db, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  const refunded = await insertInvoice(db, customer, { payment_status: 'refunded' });
  // A stale in-app intent the customer completed after the cash was recorded.
  const cash = await insertInvoice(db, customer);
  await setRow(db, cash, { payment_status: 'paid', payment_method: 'cash', stripe_payment_intent_id: 'pi_test_1', paid_at: PAID_AT });

  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(piEvent('payment_intent.succeeded', refunded));
  await signedWebhook(piEvent('payment_intent.succeeded', cash));
  warned.mock.restore();

  const refundedRow = await invoiceRow(db, refunded);
  assert.equal(refundedRow.payment_status, 'refunded');
  assert.equal(refundedRow.paid_at, null);
  assert.equal(refundedRow.payment_conflict, 'paid_twice');
  const cashRow = await invoiceRow(db, cash);
  assert.equal(cashRow.payment_method, 'cash');
  assert.equal(cashRow.payment_conflict, 'paid_twice');
  assert.match(cashRow.payment_conflict_note, /Payment pi_test_1 paid \$45\.50 by card, but this invoice was already paid by cash\. Refund needed\./);
  assert.equal(warned.mock.callCount(), 2);
});

// ---------- alc-0xd: a payment the webhook records voids the texted Stripe invoice ----------

// Card details as a real payment_intent.succeeded event carries them; none may reach a log line.
const CARD_DATA = {
  latest_charge: 'ch_secret_charge',
  payment_method: 'pm_card_secret',
  charges: { data: [{ payment_method_details: { card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2031, fingerprint: 'FPRINT-SECRET' } } }] },
};
const loggedText = (...spies: Array<{ mock: { calls: Array<{ arguments: unknown[] }> } }>) =>
  spies
    .flatMap((s) => s.mock.calls.flatMap((c) => c.arguments))
    .map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a)))
    .join('\n');

test('alc-0xd acceptance 1: payment_intent.succeeded for an invoice with an open texted Stripe invoice pays the row and voids that Stripe invoice', async () => {
  const { db, fake, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { stripe_invoice_id: 'in_texted', stripe_invoice_url: HOSTED });
  // The webhook cannot refuse a payment Stripe already took, so the row is paid first, then voided.
  let atVoid: Record<string, any> | undefined;
  fake.state.onVoid = async () => {
    atVoid = await invoiceRow(db, invoice);
  };

  assert.deepEqual(await signedWebhook(piEvent('payment_intent.succeeded', invoice, CARD_DATA)), { status: 200, json: { received: true } });

  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.payment_method, 'credit_card');
  assert.equal(row.stripe_payment_intent_id, 'pi_test_1');
  assert.equal(row.payment_conflict, null);
  assert.equal(atVoid?.payment_status, 'paid');
  assert.deepEqual(fake.find('invoices.voidInvoice').map((c) => c.args[0]), ['in_texted']);
  assert.equal(fake.state.stripeInvoiceStatus, 'void');
});

test('alc-0xd: checkout.session.completed voids the texted Stripe invoice too; an invoice never texted calls no Stripe invoice method', async () => {
  const { db, fake, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  const texted = await insertInvoice(db, customer, { total: 80, stripe_invoice_id: 'in_texted' });
  const plain = await insertInvoice(db, customer);

  await signedWebhook(checkoutEvent(texted, { payment_intent: 'pi_cs' }));
  assert.equal((await invoiceRow(db, texted)).payment_status, 'paid');
  assert.deepEqual(fake.find('invoices.voidInvoice').map((c) => c.args[0]), ['in_texted']);
  assert.equal(fake.state.stripeInvoiceStatus, 'void');

  const before = fake.calls.length;
  await signedWebhook(piEvent('payment_intent.succeeded', plain));
  assert.equal((await invoiceRow(db, plain)).payment_status, 'paid');
  assert.equal(fake.calls.length, before);
});

test('alc-0xd acceptance 2: the same payment_intent.succeeded delivered twice voids once and changes nothing the second time', async () => {
  const { db, fake, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { stripe_invoice_id: 'in_texted' });
  const event = piEvent('payment_intent.succeeded', invoice, CARD_DATA);
  const warned = mock.method(console, 'warn', () => {});
  const errors = mock.method(console, 'error', () => {});

  assert.deepEqual(await signedWebhook(event), { status: 200, json: { received: true } });
  const first = await invoiceRow(db, invoice);
  assert.deepEqual(await signedWebhook(event), { status: 200, json: { received: true } });
  const second = await invoiceRow(db, invoice);
  warned.mock.restore();
  errors.mock.restore();

  assert.equal(first.payment_status, 'paid');
  assert.equal(fake.find('invoices.voidInvoice').length, 1);
  assert.equal(fake.find('invoices.del').length, 0);
  assert.equal(fake.state.stripeInvoiceStatus, 'void');
  assert.deepEqual(second, first);
  assert.equal(second.payment_conflict, null);
  assert.equal(warned.mock.callCount(), 0);
  assert.equal(errors.mock.callCount(), 0);
});

test('alc-0xd acceptance 3: a failed void leaves the row paid, logs no card data, and flags the invoice link_open', async () => {
  const fixed = new Date('2026-12-02T15:00:00Z');
  const { db, fake, signedWebhook } = await setup({ now: fixed });
  const invoice = await insertInvoice(db, await insertCustomer(db), { stripe_invoice_id: 'in_texted' });
  fake.state.voidError = Object.assign(new Error('Stripe said: card 4242424242424242 FPRINT-SECRET'), {
    code: 'invoice_unexpected_state',
  });
  const event = piEvent('payment_intent.succeeded', invoice, CARD_DATA);
  const warned = mock.method(console, 'warn', () => {});
  const errors = mock.method(console, 'error', () => {});
  const infos = mock.method(console, 'log', () => {});

  const res = await signedWebhook(event);
  const once = await invoiceRow(db, invoice);
  // Re-delivered while Stripe still refuses: the row and the flag do not change.
  await signedWebhook(event);
  warned.mock.restore();
  errors.mock.restore();
  infos.mock.restore();

  assert.deepEqual(res, { status: 200, json: { received: true } });
  assert.equal(once.payment_status, 'paid');
  assert.equal(once.payment_method, 'credit_card');
  assert.equal(once.amount_paid, 45.5);
  assert.equal(once.payment_conflict, 'link_open');
  assert.equal(
    once.payment_conflict_note,
    '2026-12-02: Payment pi_test_1 settled this invoice, but its texted Stripe invoice in_texted could not be voided. Void it in Stripe so the customer cannot pay twice.',
  );
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.payment_conflict, 'link_open');
  assert.equal(row.payment_conflict_note, once.payment_conflict_note);
  assert.equal(fake.state.stripeInvoiceStatus, 'open');

  // One error line per failed attempt, naming the invoice, the Stripe invoice, the payment intent
  // and Stripe's error code; never Stripe's message or anything from the card.
  assert.deepEqual(errors.mock.calls[0].arguments, [
    `stripe webhook payment_intent.succeeded: could not void texted Stripe invoice in_texted (invoice ${invoice}, pi_test_1, code invoice_unexpected_state); flagged link_open`,
  ]);
  const text = loggedText(warned, errors, infos);
  for (const leak of ['4242', 'last4', 'FPRINT-SECRET', 'ch_secret_charge', 'pm_card_secret', 'visa', '2031', 'Stripe said']) {
    assert.ok(!text.includes(leak), leak);
  }
});

test('alc-0xd: a link_open flag never hides paid_twice, and outranks underpaid', async () => {
  const { db, fake, signedWebhook } = await setup();
  const customer = await insertCustomer(db);
  fake.state.voidError = Object.assign(new Error('nope'), { code: 'api_error' });
  const errors = mock.method(console, 'error', () => {});
  const warned = mock.method(console, 'warn', () => {});

  // An earlier short payment left it underpaid; a full one then pays it, and the void fails.
  const short = await insertInvoice(db, customer, { stripe_invoice_id: 'in_short' });
  await signedWebhook(piEvent('payment_intent.succeeded', short, { id: 'pi_short', amount: 100 }));
  assert.equal((await invoiceRow(db, short)).payment_conflict, 'underpaid');
  await signedWebhook(piEvent('payment_intent.succeeded', short, { id: 'pi_full' }));
  const shortRow = await invoiceRow(db, short);
  assert.equal(shortRow.payment_status, 'paid');
  assert.equal(shortRow.payment_conflict, 'link_open');
  assert.equal(shortRow.payment_conflict_note.split('\n').length, 2);

  // Paid, the void fails, then a second payment arrives: refund owed outranks the open link.
  const twice = await insertInvoice(db, customer, { stripe_invoice_id: 'in_twice' });
  await signedWebhook(piEvent('payment_intent.succeeded', twice, { id: 'pi_one' }));
  await signedWebhook(piEvent('payment_intent.succeeded', twice, { id: 'pi_two' }));
  errors.mock.restore();
  warned.mock.restore();
  const twiceRow = await invoiceRow(db, twice);
  assert.equal(twiceRow.payment_conflict, 'paid_twice');
  assert.match(twiceRow.payment_conflict_note, /in_twice could not be voided/);
  assert.match(twiceRow.payment_conflict_note, /Payment pi_two paid \$45\.50 by card, but this invoice was already paid by card\. Refund needed\./);
});

test('alc-0xd: a texted Stripe invoice the customer also paid is not changed (its invoice.paid flags paid twice)', async () => {
  const { db, fake, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { total: 80, stripe_invoice_id: 'in_texted' });
  fake.state.stripeInvoiceStatus = 'paid';
  const warned = mock.method(console, 'warn', () => {});
  await signedWebhook(piEvent('payment_intent.succeeded', invoice, { id: 'pi_app', amount: 8000 }));
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted'));
  warned.mock.restore();

  assert.equal(fake.find('invoices.voidInvoice').length, 0);
  assert.equal(fake.find('invoices.del').length, 0);
  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.stripe_payment_intent_id, 'pi_app');
  assert.equal(row.payment_conflict, 'paid_twice');
  assert.match(row.payment_conflict_note, /Stripe invoice in_texted paid \$80\.00 by card, but this invoice was already paid by card\. Refund needed\./);
});

test('alc-0xd acceptance 4: invoice.paid for the texted Stripe invoice itself never tries to void it', async () => {
  const { db, fake, signedWebhook } = await setup();
  const invoice = await insertInvoice(db, await insertCustomer(db), { total: 80, stripe_invoice_id: 'in_texted' });

  assert.deepEqual(await signedWebhook(invoicePaidEvent(invoice, 'in_texted')), { status: 200, json: { received: true } });
  await signedWebhook(invoicePaidEvent(invoice, 'in_texted')); // re-delivered

  const row = await invoiceRow(db, invoice);
  assert.equal(row.payment_status, 'paid');
  assert.equal(row.stripe_payment_intent_id, 'pi_texted');
  assert.equal(row.payment_conflict, null);
  for (const method of ['invoices.retrieve', 'invoices.voidInvoice', 'invoices.del']) {
    assert.equal(fake.find(method).length, 0, method);
  }
});

// ---------- Origin, auth, configuration ----------

test('Origin: the webhook needs none; every other POST still does', async () => {
  const { call, signedWebhook, webhook } = await setup();
  const logged = mock.method(console, 'log', () => {});
  assert.equal((await signedWebhook({ id: 'e', object: 'event', type: 'payment_intent.created', data: { object: {} } })).status, 200);
  logged.mock.restore();
  const errors = mock.method(console, 'error', () => {});
  assert.equal((await webhook('{}', 'garbage')).status, 400);
  errors.mock.restore();
  for (const path of ['/api/stripe/create-payment-intent', '/api/stripe/send-invoice', '/api/stripe/record-payment', '/api/stripe/delete-invoice', '/api/auth/login', '/api/nowhere']) {
    for (const origin of [null, 'https://evil.example']) {
      const res = await call(path, {}, { origin });
      assert.equal(res.status, 403, `${path} ${origin}`);
      assert.equal(res.json.error.code, 'BAD_ORIGIN', `${path} ${origin}`);
    }
  }
});

test('payment and invoice routes need a session; the webhook does not', async () => {
  const { payIntent, sendInvoice, recordPayment, deleteInvoice } = await setup();
  for (const res of [
    await payIntent({ invoiceId: NEW_ID }, false),
    await sendInvoice({ existingInvoiceId: NEW_ID }, false),
    await recordPayment({ invoiceId: NEW_ID, paymentMethod: 'cash' }, false),
    await deleteInvoice({ invoiceId: NEW_ID }, false),
  ]) {
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'UNAUTHENTICATED');
  }
});

test('without Stripe config the routes answer 503 STRIPE_UNCONFIGURED', async () => {
  const { payIntent, sendInvoice, signedWebhook } = await setup({ stripe: false });
  for (const res of [
    await payIntent({ invoiceId: NEW_ID }),
    await sendInvoice({ existingInvoiceId: NEW_ID }),
    await signedWebhook({ id: 'e', object: 'event', type: 'x', data: { object: {} } }),
  ]) {
    assert.equal(res.status, 503);
    assert.equal(res.json.error.code, 'STRIPE_UNCONFIGURED');
  }
});

test('without STRIPE_WEBHOOK_SECRET only the webhook answers 503', async () => {
  const { db, payIntent, signedWebhook } = await setup({ webhookSecret: false });
  const res = await signedWebhook({ id: 'e', object: 'event', type: 'x', data: { object: {} } });
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, 'STRIPE_UNCONFIGURED');
  const invoice = await insertInvoice(db, await insertCustomer(db));
  assert.equal((await payIntent({ invoiceId: invoice })).status, 200);
});
