// Port of the Supabase edge functions create-payment-intent, send-invoice-sms and stripe-webhook.
// Same request bodies, statuses, response fields and messages; errors are { error: string }.
import type { Db } from '../db.ts';
import type { Config } from '../config.ts';
import { HttpError, type Reply, type Router } from '../http/router.ts';
import { photoLinkSig } from '../storage/routes.ts';
import { addDays, todayInLouisville } from '../dates.ts';

type Metadata = Record<string, string>;

/** The Stripe methods these routes call; index.ts passes a real Stripe client, tests a fake. */
export type StripeLike = {
  paymentIntents: {
    create(params: {
      amount: number;
      currency: string;
      payment_method_types: string[];
      metadata: Metadata;
      payment_method_options?: { us_bank_account: { financial_connections: { permissions: Array<'payment_method'> } } };
    }): Promise<{ id: string; status: string; client_secret: string | null }>;
    retrieve(id: string): Promise<{ status: string; payment_method_types: string[] }>;
    cancel(id: string): Promise<unknown>;
  };
  customers: {
    create(params: { name: string; phone: string; email: string; metadata: Metadata }): Promise<{ id: string }>;
    retrieve(id: string): Promise<{ deleted?: unknown; email?: string | null }>;
    update(id: string, params: { email: string }): Promise<unknown>;
  };
  invoices: {
    create(
      params: {
        customer: string;
        collection_method: 'send_invoice';
        days_until_due: number;
        auto_advance: boolean;
        metadata: Metadata;
        footer?: string;
      },
      options: { idempotencyKey: string },
    ): Promise<{ id?: string }>;
    finalizeInvoice(id: string): Promise<{ id?: string; hosted_invoice_url?: string | null }>;
  };
  invoiceItems: {
    create(params: { customer: string; invoice: string; amount: number; currency: string; description: string }): Promise<unknown>;
  };
  webhooks: {
    constructEvent(payload: Buffer, header: string, secret: string): { type: string; data: { object: unknown } };
  };
};

const WEBHOOK_BODY_LIMIT = 1_000_000;
// Stored-intent statuses that mean money is moving or has moved; no second intent then.
const IN_PROGRESS = new Set(['processing', 'requires_action', 'succeeded']);
// Statuses Stripe lets us cancel; a superseded stored intent in one of these is cancelled.
const CANCELABLE = new Set(['requires_payment_method', 'requires_confirmation', 'requires_capture']);
const IN_PROGRESS_ERROR = 'A payment for this invoice is already in progress';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Supabase answered a non-uuid id with a query error, which the functions treated as "not found".
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_RE.test(value);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
const fail = (status: number, error: string): Reply => ({ status, json: { error } });

// Mirror of src/hooks/useJobs.ts SERVICE_TYPES.
const SERVICE_LABELS: Record<string, string> = {
  mowing: 'Mowing',
  edging: 'Edging',
  leaf_removal: 'Leaf Removal',
  aeration: 'Aeration',
  landscaping: 'Landscaping',
  garden_bed_design: 'Garden Bed Design',
  hedge_trimming: 'Hedge Trimming',
  tree_removal: 'Tree Removal',
  tilling: 'Tilling',
  snow_removal: 'Snow Removal',
  spraying: 'Spraying',
  weed_removal: 'Weed Removal',
  mulching: 'Mulching',
  seeding_grass: 'Seeding Grass',
  french_drain: 'French Drain Installation',
};

function getServiceLabels(serviceType: string): string {
  return serviceType
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((t) => SERVICE_LABELS[t] ?? t)
    .join(', ');
}

type JobData = {
  customer_id: string;
  job_id?: string;
  service_type: string;
  amount: number;
  notes?: string;
  due_days?: number;
};

type PaymentIntentObject = {
  id?: string;
  amount: number;
  amount_received?: number;
  metadata?: Metadata;
  payment_method_types?: string[];
};
type CheckoutSessionObject = { metadata?: Metadata | null; payment_status?: string; amount_total?: number | null };
type InvoiceObject = {
  id?: string;
  metadata?: Metadata | null;
  payment_intent?: unknown;
  status_transitions?: { paid_at?: number | null } | null;
  amount_paid?: number | null;
};

export function registerStripeRoutes(
  r: Router,
  deps: { db: Db; config: Config; stripe: StripeLike | null; publicOrigin: string; now?: () => Date },
): void {
  const { db, config, publicOrigin } = deps;
  const now = deps.now ?? (() => new Date());

  function requireStripe(): StripeLike {
    if (!config.stripe || !deps.stripe) throw new HttpError(503, 'STRIPE_UNCONFIGURED', 'Payments are not configured');
    return deps.stripe;
  }

  // The functions' catch-all: 500 with the error's message. Logged by message only, never the body.
  async function caught(label: string, fn: () => Promise<Reply>): Promise<Reply> {
    try {
      return await fn();
    } catch (err) {
      console.error(`${label} error:`, errorMessage(err));
      return fail(500, errorMessage(err));
    }
  }

  // ---------- create-payment-intent ----------

  // Best effort: a failed cancel is logged by ids only (Stripe's message is not logged) and swallowed.
  async function cancelQuietly(stripe: StripeLike, paymentIntentId: string, invoiceId: string): Promise<void> {
    try {
      await stripe.paymentIntents.cancel(paymentIntentId);
    } catch {
      console.warn(`create-payment-intent: could not cancel payment intent ${paymentIntentId} (invoice ${invoiceId})`);
    }
  }

  r.add(
    'POST',
    '/api/stripe/create-payment-intent',
    async (ctx) => {
      const stripe = requireStripe();
      return caught('create-payment-intent', async () => {
        const { invoiceId, paymentMethodType } = isObject(ctx.body) ? ctx.body : {};
        if (!invoiceId) return fail(400, 'invoiceId is required');
        if (!isUuid(invoiceId)) return fail(404, 'Invoice not found');

        const { rows } = await db.query<{
          total: number;
          invoice_number: string;
          payment_status: string;
          stripe_payment_intent_id: string | null;
        }>('select total, invoice_number, payment_status, stripe_payment_intent_id from invoices where id = $1', [
          invoiceId,
        ]);
        const invoice = rows[0];
        if (!invoice) return fail(404, 'Invoice not found');
        if (invoice.payment_status === 'paid') return fail(400, 'Invoice already paid');
        // An ACH debit can sit in processing for days; a second intent would charge twice.
        if (invoice.payment_status === 'processing') return fail(409, 'A payment for this invoice is already processing');
        // The stored intent may be further along than the webhook has told us. If Stripe does not
        // know the id (resource_missing: e.g. an imported id from another Stripe mode or account),
        // it counts as no stored intent; any other retrieve failure fails closed with a 500 rather
        // than risk a second charge.
        const storedId = invoice.stripe_payment_intent_id;
        let supersededStatus: string | null = null;
        if (storedId) {
          let current: { status: string } | null;
          try {
            current = await stripe.paymentIntents.retrieve(storedId);
          } catch (err) {
            if (!(isObject(err) && err.code === 'resource_missing')) throw err;
            console.warn(`create-payment-intent: stored payment intent unknown to Stripe (invoice ${invoiceId}); creating a new one`);
            current = null;
          }
          if (current && IN_PROGRESS.has(current.status)) return fail(409, IN_PROGRESS_ERROR);
          supersededStatus = current?.status ?? null;
        }

        const amount = Math.round(Number(invoice.total) * 100); // cents
        const methodType = (paymentMethodType || 'card') as string;
        const paymentIntent = await stripe.paymentIntents.create({
          amount,
          currency: 'usd',
          payment_method_types: [methodType],
          metadata: { invoiceId, invoiceNumber: invoice.invoice_number },
          ...(methodType === 'us_bank_account'
            ? {
                payment_method_options: {
                  us_bank_account: { financial_connections: { permissions: ['payment_method'] } },
                },
              }
            : {}),
        });

        // The checks above ran before two Stripe round-trips, so they are repeated in the UPDATE: the
        // invoice must still be unpaid, not processing, and hold the intent read above. Otherwise a
        // webhook (the stored intent paid in another tab) or a concurrent create got there first, and
        // this intent is cancelled rather than handed out.
        // Unlike the function, a failure to store the intent id is fatal: the client must not get a
        // secret for an intent the invoice does not know about.
        let stored: number;
        try {
          const { rows } = await db.query(
            `update invoices set stripe_payment_intent_id = $1, stripe_payment_status = $2
             where id = $3 and payment_status not in ('paid', 'processing')
               and stripe_payment_intent_id is not distinct from $4
             returning id`,
            [paymentIntent.id, paymentIntent.status, invoiceId, storedId],
          );
          stored = rows.length;
        } catch (err) {
          console.error(`create-payment-intent: could not store payment intent (invoice ${invoiceId}):`, errorMessage(err));
          return fail(500, 'Could not save the payment. Please try again.');
        }
        if (stored === 0) {
          await cancelQuietly(stripe, paymentIntent.id, invoiceId);
          return fail(409, IN_PROGRESS_ERROR);
        }
        if (storedId && supersededStatus && CANCELABLE.has(supersededStatus)) {
          await cancelQuietly(stripe, storedId, invoiceId);
        }

        return { status: 200, json: { clientSecret: paymentIntent.client_secret, paymentIntentId: paymentIntent.id } };
      });
    },
    { auth: true },
  );

  // ---------- send-invoice (was send-invoice-sms) ----------

  async function getNextInvoiceNumber(): Promise<string> {
    const prefix = `INV-${todayInLouisville(now()).replace(/-/g, '')}`;
    const { rows } = await db.query<{ invoice_number: string }>(
      'select invoice_number from invoices where invoice_number like $1 order by invoice_number desc limit 1',
      [`${prefix}%`],
    );
    if (rows.length > 0) {
      const lastNum = parseInt(rows[0].invoice_number.split('-')[2] || '0', 10);
      return `${prefix}-${String(lastNum + 1).padStart(3, '0')}`;
    }
    return `${prefix}-001`;
  }

  // Ensure a Stripe Customer exists and return its id. A concurrent create loses on the UNIQUE
  // constraint and re-reads the winner's id.
  async function ensureStripeCustomer(stripe: StripeLike, customerId: string): Promise<string> {
    const { rows } = isUuid(customerId)
      ? await db.query<{ name: string; phone: string; email: string | null; stripe_customer_id: string | null }>(
          'select name, phone, email, stripe_customer_id from customers where id = $1',
          [customerId],
        )
      : { rows: [] };
    const customer = rows[0];
    if (!customer) throw new Error(`Customer ${customerId} not found`);

    // `collection_method: 'send_invoice'` requires an email on the Stripe Customer. The placeholder
    // is on a domain Aaron controls; Stripe emails stay off via auto_advance: false and the
    // Dashboard toggles.
    const email = customer.email ?? `no-reply+${customerId}@aaronslawncare.com`;

    if (customer.stripe_customer_id) {
      // Customers created before the email fix may lack one; patch so finalization succeeds.
      try {
        const existing = await stripe.customers.retrieve(customer.stripe_customer_id);
        if (!existing.deleted && !existing.email) {
          await stripe.customers.update(customer.stripe_customer_id, { email });
        }
      } catch (err) {
        console.warn('Stripe Customer verify/patch failed:', errorMessage(err));
      }
      return customer.stripe_customer_id;
    }

    const created = await stripe.customers.create({
      name: customer.name,
      phone: customer.phone,
      email,
      metadata: { app_customer_id: customerId },
    });

    try {
      await db.query('update customers set stripe_customer_id = $1 where id = $2', [created.id, customerId]);
    } catch (err) {
      const { rows: reread } = await db.query<{ stripe_customer_id: string | null }>(
        'select stripe_customer_id from customers where id = $1',
        [customerId],
      );
      if (reread[0]?.stripe_customer_id) return reread[0].stripe_customer_id;
      throw err;
    }
    return created.id;
  }

  // Replaces the function's 90-day Supabase signed URL with a signed /api/p link. With no live
  // photos row for the path, or no PHOTO_LINK_SECRET, the invoice goes out without the link.
  async function photoUrl(photoPath: unknown): Promise<string | null> {
    const secret = config.photoLinkSecret;
    if (!photoPath || typeof photoPath !== 'string' || !secret) return null;
    const { rows } = await db.query<{ id: string }>(
      'select id from photos where storage_path = $1 and deleted_at is null limit 1',
      [photoPath],
    );
    if (rows.length === 0) return null;
    return `${publicOrigin}/api/p?id=${rows[0].id}&sig=${photoLinkSig(secret, rows[0].id)}`;
  }

  async function buildLineItemDescription(
    baseDescription: string,
    photoPath: unknown,
  ): Promise<{ itemDescription: string; footerText?: string }> {
    const url = await photoUrl(photoPath);
    if (!url) return { itemDescription: baseDescription };
    const combined = `${baseDescription} — After photo: ${url}`;
    if (combined.length <= 500) return { itemDescription: combined };
    const footerCandidate = `After photo: ${url}`;
    if (footerCandidate.length <= 500) return { itemDescription: baseDescription, footerText: footerCandidate };
    // Either too long: silently skip the photo link.
    return { itemDescription: baseDescription };
  }

  // Branch A: { invoiceId, jobData, photoPath? } creates the Stripe invoice and the app invoice row.
  async function sendNewInvoice(stripe: StripeLike, input: Record<string, unknown>): Promise<Reply> {
    const invoiceId = input.invoiceId as string;
    const { customer_id, job_id, service_type, amount, notes, due_days = 7 } = input.jobData as JobData;

    const stripeCustomerId = await ensureStripeCustomer(stripe, customer_id);
    const baseDescription = getServiceLabels(service_type) || 'Lawn care service';
    const { itemDescription, footerText } = await buildLineItemDescription(baseDescription, input.photoPath);

    // Create the invoice first (empty draft), then attach the line item to it explicitly: Stripe
    // no longer pulls pending items into manual invoices.
    const createdInvoice = await stripe.invoices.create(
      {
        customer: stripeCustomerId,
        collection_method: 'send_invoice',
        days_until_due: due_days,
        auto_advance: false, // suppress Stripe dunning
        metadata: { app_invoice_id: invoiceId },
        ...(footerText ? { footer: footerText } : {}),
      },
      { idempotencyKey: invoiceId },
    );
    await stripe.invoiceItems.create({
      customer: stripeCustomerId,
      invoice: createdInvoice.id!,
      amount: Math.round(amount * 100),
      currency: 'usd',
      description: itemDescription,
    });
    const finalized = await stripe.invoices.finalizeInvoice(createdInvoice.id!);

    // Calendar dates (invoice date, due date, invoice number) are Louisville dates, not UTC dates.
    const invoiceDate = todayInLouisville(now());
    const dueDate = addDays(invoiceDate, due_days);
    const invoiceNumber = await getNextInvoiceNumber();

    await db.query(
      `insert into invoices (id, customer_id, job_id, invoice_number, invoice_date, due_date, subtotal, tax, total,
         payment_status, notes, stripe_invoice_id, stripe_invoice_url)
       values ($1, $2, $3, $4, $5, $6, $7, 0, $7, 'unpaid', $8, $9, $10)`,
      [
        invoiceId,
        customer_id,
        job_id ?? null,
        invoiceNumber,
        invoiceDate,
        dueDate,
        amount,
        notes ?? null,
        finalized.id ?? null,
        finalized.hosted_invoice_url ?? null,
      ],
    );

    return {
      status: 200,
      json: { success: true, invoiceId, stripe_invoice_id: finalized.id, hosted_invoice_url: finalized.hosted_invoice_url },
    };
  }

  // Branch B: { existingInvoiceId } (re)sends a Stripe invoice for an existing app invoice.
  async function sendExistingInvoice(stripe: StripeLike, existingInvoiceId: unknown): Promise<Reply> {
    const { rows } = isUuid(existingInvoiceId)
      ? await db.query<{
          id: string;
          customer_id: string;
          total: number;
          notes: string | null;
          payment_status: string;
          stripe_invoice_id: string | null;
          stripe_invoice_url: string | null;
          job_service_type: string | null;
        }>(
          `select i.id, i.customer_id, i.total, i.notes, i.payment_status, i.stripe_invoice_id, i.stripe_invoice_url,
             j.service_type as job_service_type
           from invoices i left join jobs j on j.id = i.job_id
           where i.id = $1`,
          [existingInvoiceId],
        )
      : { rows: [] };
    const invoice = rows[0];
    if (!invoice) return fail(404, 'Invoice not found');

    if (invoice.payment_status === 'paid') {
      return { status: 200, json: { error: 'Invoice already paid', alreadyPaid: true } };
    }

    // Fast path: a Stripe invoice already exists for this row; return it unchanged.
    if (invoice.stripe_invoice_id && invoice.stripe_invoice_url) {
      return {
        status: 200,
        json: {
          success: true,
          invoiceId: invoice.id,
          stripe_invoice_id: invoice.stripe_invoice_id,
          hosted_invoice_url: invoice.stripe_invoice_url,
        },
      };
    }

    const stripeCustomerId = await ensureStripeCustomer(stripe, invoice.customer_id);

    // Line item description: the job's service type, else the notes, else generic.
    let baseDescription: string;
    if (invoice.job_service_type) {
      baseDescription = getServiceLabels(invoice.job_service_type) || 'Lawn care service';
    } else if (invoice.notes) {
      baseDescription = invoice.notes;
    } else {
      baseDescription = 'Lawn care service';
    }
    const amount = Number(invoice.total);

    const createdInvoice = await stripe.invoices.create(
      {
        customer: stripeCustomerId,
        collection_method: 'send_invoice',
        days_until_due: 7,
        auto_advance: false,
        metadata: { app_invoice_id: invoice.id },
      },
      // A fresh key per call: a failed first attempt would otherwise replay its cached error for
      // 24h. Double-tap protection here is the UI's disabled-while-pending button.
      { idempotencyKey: `${invoice.id}-${Date.now()}` },
    );
    await stripe.invoiceItems.create({
      customer: stripeCustomerId,
      invoice: createdInvoice.id!,
      amount: Math.round(amount * 100),
      currency: 'usd',
      description: baseDescription,
    });
    const finalized = await stripe.invoices.finalizeInvoice(createdInvoice.id!);

    await db.query('update invoices set stripe_invoice_id = $1, stripe_invoice_url = $2 where id = $3', [
      finalized.id ?? null,
      finalized.hosted_invoice_url ?? null,
      invoice.id,
    ]);

    return {
      status: 200,
      json: {
        success: true,
        invoiceId: invoice.id,
        stripe_invoice_id: finalized.id,
        hosted_invoice_url: finalized.hosted_invoice_url,
      },
    };
  }

  r.add(
    'POST',
    '/api/stripe/send-invoice',
    async (ctx) => {
      const stripe = requireStripe();
      return caught('send-invoice-sms', async () => {
        const input = ctx.body;
        if (isObject(input) && 'invoiceId' in input && 'jobData' in input) return sendNewInvoice(stripe, input);
        if (isObject(input) && 'existingInvoiceId' in input && input.existingInvoiceId) {
          return sendExistingInvoice(stripe, input.existingInvoiceId);
        }
        return fail(400, 'Invalid input: expected {invoiceId, jobData} or {existingInvoiceId}');
      });
    },
    { auth: true },
  );

  // ---------- webhook ----------

  // Guard conditions are checked in the UPDATE itself, not read first. Resolves to rows updated.
  //   paymentIntentId: the invoice holds no intent yet or this one (an old or abandoned intent's
  //     events cannot change it).
  //   notPaid: never touch a paid invoice (a late or reordered event cannot pull it back).
  //   minTotalCents: the amount collected covers the invoice total.
  type Guard = { paymentIntentId?: string | null; notPaid?: boolean; minTotalCents?: number };
  const markInvoice = async (id: string, set: Record<string, unknown>, guard?: Guard): Promise<number> => {
    const keys = Object.keys(set);
    const params: unknown[] = [id, ...keys.map((k) => set[k])];
    let where = 'id = $1';
    if (guard?.paymentIntentId !== undefined) {
      params.push(guard.paymentIntentId);
      where += ` and (stripe_payment_intent_id is null or stripe_payment_intent_id = $${params.length})`;
    }
    if (guard?.notPaid) where += ` and payment_status <> 'paid'`;
    if (guard?.minTotalCents !== undefined) {
      params.push(guard.minTotalCents);
      where += ` and $${params.length} >= round(total * 100)`;
    }
    const { rows } = await db.query(
      `update invoices set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where ${where} returning id`,
      params,
    );
    return rows.length;
  };

  async function onPaymentIntent(type: string, pi: PaymentIntentObject, set: Record<string, unknown>): Promise<void> {
    const invoiceId = pi.metadata?.invoiceId;
    if (!isUuid(invoiceId)) return;
    const paymentIntentId = typeof pi.id === 'string' ? pi.id : null;
    if (type === 'payment_intent.succeeded') return onPaymentSucceeded(invoiceId, paymentIntentId, pi, set);
    const updated = await markInvoice(invoiceId, set, { paymentIntentId, notPaid: true });
    if (updated === 0) {
      console.warn(`stripe webhook ${type} updated no invoice (invoice ${invoiceId}, payment intent ${paymentIntentId})`);
    }
  }

  // A succeeded intent marks an unpaid invoice paid and records its own intent id, even if a newer
  // intent was stored since (the money was collected), as long as it covers the invoice total.
  // When nothing is updated, the row says why: already paid (silent for the same intent
  // re-delivered, a review line for a second intent), or paid less than the total.
  async function onPaymentSucceeded(
    invoiceId: string,
    paymentIntentId: string | null,
    pi: PaymentIntentObject,
    set: Record<string, unknown>,
  ): Promise<void> {
    const receivedCents = Number(pi.amount_received ?? pi.amount ?? 0);
    const updated = await markInvoice(
      invoiceId,
      paymentIntentId ? { ...set, stripe_payment_intent_id: paymentIntentId } : set,
      { notPaid: true, minTotalCents: receivedCents },
    );
    if (updated > 0) return;

    const { rows } = await db.query<{ payment_status: string; stripe_payment_intent_id: string | null; total: number }>(
      'select payment_status, stripe_payment_intent_id, total from invoices where id = $1',
      [invoiceId],
    );
    const row = rows[0];
    const type = 'payment_intent.succeeded';
    if (row?.payment_status === 'paid') {
      if (row.stripe_payment_intent_id !== paymentIntentId) {
        console.warn(
          `possible duplicate payment, review for refund (invoice ${invoiceId}, stored payment intent ${row.stripe_payment_intent_id}, event payment intent ${paymentIntentId})`,
        );
      }
      return;
    }
    if (row && receivedCents < Math.round(Number(row.total) * 100)) {
      console.warn(`succeeded payment below invoice total (${type}, invoice ${invoiceId}, payment intent ${paymentIntentId})`);
      return;
    }
    console.warn(`stripe webhook ${type} updated no invoice (invoice ${invoiceId}, payment intent ${paymentIntentId})`);
  }

  async function onInvoicePaid(stripe: StripeLike, inv: InvoiceObject): Promise<void> {
    const appInvoiceId = inv.metadata?.app_invoice_id;
    if (!appInvoiceId) return;

    // Defense in depth against metadata spoofing: the row must already hold this Stripe invoice id.
    const { rows } = isUuid(appInvoiceId)
      ? await db.query<{ stripe_invoice_id: string | null }>('select stripe_invoice_id from invoices where id = $1', [
          appInvoiceId,
        ])
      : { rows: [] };
    const row = rows[0];
    if (!row || row.stripe_invoice_id !== inv.id) {
      console.warn('invoice.paid metadata mismatch', {
        appInvoiceId,
        eventInvoiceId: inv.id,
        rowStripeId: row?.stripe_invoice_id,
      });
      return;
    }

    // The payment method comes from the PaymentIntent.
    let paymentMethod: 'credit_card' | 'ach' = 'credit_card';
    let paymentIntentId: string | null = null;
    const piRef = inv.payment_intent;
    if (piRef && typeof piRef === 'string') {
      paymentIntentId = piRef;
      try {
        const pi = await stripe.paymentIntents.retrieve(piRef);
        if (pi.payment_method_types?.[0] === 'us_bank_account') paymentMethod = 'ach';
      } catch (err) {
        console.warn('Failed to retrieve PaymentIntent for payment_method derivation:', errorMessage(err));
      }
    }

    const paidAt = inv.status_transitions?.paid_at
      ? new Date(inv.status_transitions.paid_at * 1000).toISOString()
      : new Date().toISOString();

    await markInvoice(appInvoiceId, {
      payment_status: 'paid',
      stripe_payment_status: 'succeeded',
      paid_at: paidAt,
      amount_paid: (inv.amount_paid ?? 0) / 100,
      payment_method: paymentMethod,
      stripe_payment_intent_id: paymentIntentId,
    });
  }

  // Unlike supabase-js, a failed DB write throws here, so Stripe gets a 500 and retries the event.
  async function handleEvent(stripe: StripeLike, event: { type: string; data: { object: unknown } }): Promise<void> {
    const object = event.data.object;
    switch (event.type) {
      case 'payment_intent.succeeded': {
        const pi = object as PaymentIntentObject;
        await onPaymentIntent(event.type, pi, {
          payment_status: 'paid',
          stripe_payment_status: 'succeeded',
          paid_at: new Date().toISOString(),
          amount_paid: pi.amount / 100,
          payment_method: pi.payment_method_types?.[0] === 'us_bank_account' ? 'ach' : 'credit_card',
        });
        break;
      }
      case 'payment_intent.processing':
        await onPaymentIntent(event.type, object as PaymentIntentObject, {
          payment_status: 'processing',
          stripe_payment_status: 'processing',
        });
        break;
      case 'payment_intent.payment_failed':
        await onPaymentIntent(event.type, object as PaymentIntentObject, {
          payment_status: 'failed',
          stripe_payment_status: 'failed',
        });
        break;
      case 'checkout.session.completed': {
        const session = object as CheckoutSessionObject;
        const invoiceId = session.metadata?.invoiceId;
        if (isUuid(invoiceId) && session.payment_status === 'paid') {
          await markInvoice(invoiceId, {
            payment_status: 'paid',
            stripe_payment_status: 'succeeded',
            paid_at: new Date().toISOString(),
            amount_paid: (session.amount_total ?? 0) / 100,
            payment_method: 'credit_card',
          });
        }
        break;
      }
      case 'invoice.paid':
        await onInvoicePaid(stripe, object as InvoiceObject);
        break;
      default:
        console.log(`Unhandled event type: ${event.type}`);
    }
  }

  // No session and no Origin (Stripe sends neither); the Stripe-Signature over the raw bytes is
  // the authentication.
  r.add(
    'POST',
    '/api/stripe/webhook',
    async (ctx) => {
      const stripe = requireStripe();
      const secret = config.stripe?.webhookSecret;
      if (!secret) throw new HttpError(503, 'STRIPE_UNCONFIGURED', 'Stripe webhooks are not configured');

      const signature = ctx.req.headers['stripe-signature'];
      if (typeof signature !== 'string' || !signature) return fail(400, 'Missing stripe-signature header');

      let event: { type: string; data: { object: unknown } };
      try {
        event = stripe.webhooks.constructEvent(ctx.body as Buffer, signature, secret);
      } catch (err) {
        console.error('Webhook signature verification failed:', errorMessage(err));
        return fail(400, `Webhook Error: ${errorMessage(err)}`);
      }

      await handleEvent(stripe, event);
      return { status: 200, json: { received: true } };
    },
    { rawBody: WEBHOOK_BODY_LIMIT, skipOrigin: true },
  );
}
