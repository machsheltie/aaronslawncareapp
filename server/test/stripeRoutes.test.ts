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
  };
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
        return { id: 'in_test_1' };
      },
      async finalizeInvoice(id) {
        rec('invoices.finalizeInvoice', id);
        return { id: 'in_test_1', hosted_invoice_url: HOSTED };
      },
    },
    invoiceItems: {
      async create(params) {
        rec('invoiceItems.create', params);
        return {};
      },
    },
    webhooks: real.webhooks,
  };
  const find = (method: string) => calls.filter((c) => c.method === method);
  return { stripe, calls, state, find };
}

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
    trustedProxyHops: 1,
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
  // The routes' view of the DB; failInvoiceUpdates makes every invoice UPDATE throw.
  const routeDb: Db = opts.failInvoiceUpdates
    ? {
        async query<R>(text: string, params?: unknown[]) {
          if (/^\s*update invoices/i.test(text)) throw new Error('connection terminated unexpectedly');
          return db.query<R>(text, params);
        },
      }
    : db;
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
  return { db, fake, base, cookie, call, payIntent, sendInvoice, webhook, signedWebhook };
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
    { idempotencyKey: NEW_ID },
  ]);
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

test('send-invoice {existingInvoiceId}: alreadyPaid, fast path, create, not found', async () => {
  const { db, fake, sendInvoice } = await setup();
  const customer = await insertCustomer(db);

  const paid = await insertInvoice(db, customer, { payment_status: 'paid' });
  assert.deepEqual(await sendInvoice({ existingInvoiceId: paid }), {
    status: 200,
    json: { error: 'Invoice already paid', alreadyPaid: true },
  });

  const sent = await insertInvoice(db, customer, { stripe_invoice_id: 'in_prev', stripe_invoice_url: 'https://invoice.stripe.com/i/prev' });
  assert.deepEqual(await sendInvoice({ existingInvoiceId: sent }), {
    status: 200,
    json: { success: true, invoiceId: sent, stripe_invoice_id: 'in_prev', hosted_invoice_url: 'https://invoice.stripe.com/i/prev' },
  });
  assert.equal(fake.calls.length, 0);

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
  assert.match(options.idempotencyKey, new RegExp(`^${withJob}-\\d+$`));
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
  const c = await insertInvoice(db, customer);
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

// ---------- Origin, auth, configuration ----------

test('Origin: the webhook needs none; every other POST still does', async () => {
  const { call, signedWebhook, webhook } = await setup();
  const logged = mock.method(console, 'log', () => {});
  assert.equal((await signedWebhook({ id: 'e', object: 'event', type: 'payment_intent.created', data: { object: {} } })).status, 200);
  logged.mock.restore();
  const errors = mock.method(console, 'error', () => {});
  assert.equal((await webhook('{}', 'garbage')).status, 400);
  errors.mock.restore();
  for (const path of ['/api/stripe/create-payment-intent', '/api/stripe/send-invoice', '/api/auth/login', '/api/nowhere']) {
    for (const origin of [null, 'https://evil.example']) {
      const res = await call(path, {}, { origin });
      assert.equal(res.status, 403, `${path} ${origin}`);
      assert.equal(res.json.error.code, 'BAD_ORIGIN', `${path} ${origin}`);
    }
  }
});

test('payment and invoice routes need a session; the webhook does not', async () => {
  const { payIntent, sendInvoice } = await setup();
  for (const res of [await payIntent({ invoiceId: NEW_ID }, false), await sendInvoice({ existingInvoiceId: NEW_ID }, false)]) {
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
