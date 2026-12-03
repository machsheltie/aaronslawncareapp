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
    retrieve(id: string): Promise<{ id?: string; status?: string | null; total?: number | null; hosted_invoice_url?: string | null }>;
    voidInvoice(id: string): Promise<{ id?: string; status?: string | null }>;
    del(id: string): Promise<unknown>;
  };
  invoiceItems: {
    create(
      params: { customer: string; invoice: string; amount: number; currency: string; description: string },
      options: { idempotencyKey: string },
    ): Promise<unknown>;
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
const ALREADY_PAID_BY_LINK = 'The customer already paid this invoice through the texted payment link.';
// alc-dfl: an invoice part paid through Stripe (an underpaid payment) takes the rest only by Mark Paid.
const PART_PAID_ERROR = 'Part of this invoice was already paid through Stripe. Record the rest with Mark Paid.';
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

/**
 * What voidPayableStripeInvoice found and did:
 *   voided:       it was open or uncollectible (the customer could still pay it) and is now void.
 *   already_void: it was void before this call.
 *   paid:         the customer already paid it in Stripe. Nothing was changed; the caller decides.
 *   draft_deleted: a draft (a send still in flight, or one that stopped before finalizing) is now
 *                 deleted, so that send cannot finalize it and make it payable afterwards (alc-dud).
 *   not_payable:  another status Stripe does not let a customer pay.
 *   missing:      Stripe does not know the id (e.g. imported from another Stripe mode or account,
 *                 or a draft already deleted).
 */
export type StripeInvoiceVoidOutcome = 'voided' | 'already_void' | 'paid' | 'draft_deleted' | 'not_payable' | 'missing';

// Statuses in which a customer can still pay a finalized Stripe invoice through its hosted link.
const PAYABLE_STRIPE_INVOICE = new Set(['open', 'uncollectible']);

/**
 * Makes an app invoice's texted Stripe invoice unpayable before the app settles (cash, check) or
 * deletes the invoice another way, so the customer cannot pay it a second time.
 *
 * Call it before changing the app row, and change the row only if it resolves. Any Stripe failure
 * other than an unknown id throws, so the caller can refuse and change nothing. A `paid` outcome
 * changes nothing in Stripe: the customer already paid, and the caller must not record a second payment.
 */
export async function voidPayableStripeInvoice(stripe: StripeLike, stripeInvoiceId: string): Promise<StripeInvoiceVoidOutcome> {
  let status: string | null | undefined;
  try {
    ({ status } = await stripe.invoices.retrieve(stripeInvoiceId));
  } catch (err) {
    if (isObject(err) && err.code === 'resource_missing') return 'missing';
    throw err;
  }
  if (status === 'paid') return 'paid';
  if (status === 'void') return 'already_void';
  if (status === 'draft') {
    // Stripe deletes only drafts. If a send finalized it since the retrieve, this throws and the
    // caller changes nothing; a retry then finds it open and voids it.
    await stripe.invoices.del(stripeInvoiceId);
    return 'draft_deleted';
  }
  if (!status || !PAYABLE_STRIPE_INVOICE.has(status)) return 'not_payable';
  await stripe.invoices.voidInvoice(stripeInvoiceId);
  return 'voided';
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
type CheckoutSessionObject = {
  id?: string;
  metadata?: Metadata | null;
  payment_status?: string;
  amount_total?: number | null;
  payment_intent?: unknown;
};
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
          stripe_invoice_id: string | null;
          amount_paid: number | null;
        }>(
          `select total, invoice_number, payment_status, stripe_payment_intent_id, stripe_invoice_id, amount_paid
           from invoices where id = $1`,
          [invoiceId],
        );
        const invoice = rows[0];
        if (!invoice) return fail(404, 'Invoice not found');
        if (invoice.payment_status === 'paid') return fail(400, 'Invoice already paid');
        // An ACH debit can sit in processing for days; a second intent would charge twice.
        if (invoice.payment_status === 'processing') return fail(409, 'A payment for this invoice is already processing');
        // alc-dfl: an intent charges the whole total, so an invoice part paid through Stripe (an
        // underpaid payment) would be paid twice over. The rest is recorded with Mark Paid.
        if (Number(invoice.amount_paid ?? 0) > 0) return fail(409, PART_PAID_ERROR);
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

        // alc-dfl: the Stripe invoice texted to the customer is voided before the intent exists, so the
        // customer cannot pay both. If it cannot be voided (Stripe unreachable), no intent is created.
        // If the customer already paid it, there is nothing left to charge.
        const voided = await voidTextedInvoice('create-payment-intent', invoiceId, invoice.stripe_invoice_id);
        if (typeof voided === 'object') return voided;
        if (voided === 'paid') return fail(409, `${ALREADY_PAID_BY_LINK} No card or bank payment was started.`);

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

        // The checks above ran before several Stripe round-trips, so they are repeated in the UPDATE: the
        // invoice must still be unpaid, not processing, and hold the intent read above. Otherwise a
        // webhook (the stored intent paid in another tab) or a concurrent create got there first, and
        // this intent is cancelled rather than handed out. It must also still hold the texted Stripe
        // invoice just voided (alc-dfl), and nothing may have been paid on it meanwhile: a send may
        // have texted a new payable one, or a short payment may have come in.
        // Unlike the function, a failure to store the intent id is fatal: the client must not get a
        // secret for an intent the invoice does not know about.
        let stored: number;
        try {
          const { rows } = await db.query(
            `update invoices set stripe_payment_intent_id = $1, stripe_payment_status = $2
             where id = $3 and payment_status not in ('paid', 'processing')
               and stripe_payment_intent_id is not distinct from $4
               and stripe_invoice_id is not distinct from $5 and coalesce(amount_paid, 0) = 0
             returning id`,
            [paymentIntent.id, paymentIntent.status, invoiceId, storedId, invoice.stripe_invoice_id],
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

  // ---------- alc-lwo: one job, at most one live Stripe invoice ----------
  // The app row is saved before anything is created in Stripe, and the Stripe invoice id is saved
  // before Stripe finalizes it (finalizing is what makes it payable). A retry (a lost reply on weak
  // signal) finds the row and its Stripe invoice and reuses them; the Stripe calls carry
  // idempotency keys derived from the app invoice id, so a retry after a failed save gets the same
  // Stripe invoice back instead of a second one. A resend reuses the open Stripe invoice unless
  // the total changed; then the old one is voided first and a new one created.

  type AppInvoice = {
    id: string;
    customer_id: string;
    total: number;
    notes: string | null;
    payment_status: string;
    amount_paid: number | null;
    stripe_invoice_id: string | null;
    stripe_invoice_url: string | null;
    job_service_type: string | null;
  };

  const ONE_LIVE_PER_JOB = 'invoices_one_live_per_job';
  const INVOICE_CHANGED = 'This invoice changed while it was being sent. Please try again.';

  async function findInvoice(where: string, params: unknown[]): Promise<AppInvoice | undefined> {
    const { rows } = await db.query<AppInvoice>(
      `select i.id, i.customer_id, i.total, i.notes, i.payment_status, i.amount_paid, i.stripe_invoice_id,
         i.stripe_invoice_url, j.service_type as job_service_type
       from invoices i left join jobs j on j.id = i.job_id
       where ${where}`,
      params,
    );
    return rows[0];
  }
  const liveInvoice = (id: string) => findInvoice('i.id = $1 and i.deleted_at is null', [id]);
  const liveInvoiceForJob = (jobId: string) => findInvoice('i.job_id = $1 and i.deleted_at is null', [jobId]);

  const uniqueViolation = (err: unknown, constraint: string) =>
    isObject(err) && err.code === '23505' && errorMessage(err).includes(constraint);

  const alreadyPaid = (invoiceId: string): Reply => ({
    status: 200,
    json: { error: 'Invoice already paid', alreadyPaid: true, invoiceId },
  });
  const sent = (invoiceId: string, stripeInvoiceId: string, url: string | null | undefined): Reply => ({
    status: 200,
    json: { success: true, invoiceId, stripe_invoice_id: stripeInvoiceId, hosted_invoice_url: url },
  });

  // ---------- alc-dud: a send never makes a payable link for a settled, deleted or processing invoice ----------
  // Same parity as create-payment-intent: a paid or processing invoice gets no new payable link.
  const NOT_SENDABLE = new Set(['paid', 'processing']);
  const PROCESSING_ERROR = 'A payment for this invoice is already processing';
  const WITHDRAW_FAILED =
    'This invoice was paid, deleted or changed while it was being sent, and its Stripe invoice could not be cancelled. Check it in Stripe before the customer pays it.';
  // A reply that stops a send before any Stripe call, or null to go on.
  // alc-85m: a part-paid invoice (an underpaid Stripe payment sits in amount_paid) is refused with a
  // 409, the same as create-payment-intent. A send texts a link for the whole total, so the customer
  // would be asked to pay it again; the rest is recorded with Mark Paid.
  const unsendable = (invoice: { id: string; payment_status: string; amount_paid?: number | null }): Reply | null =>
    invoice.payment_status === 'paid'
      ? alreadyPaid(invoice.id)
      : invoice.payment_status === 'processing'
        ? fail(409, PROCESSING_ERROR)
        : Number(invoice.amount_paid ?? 0) > 0
          ? fail(409, PART_PAID_ERROR)
          : null;

  // The row is live, neither paid nor processing, and still holds this send's Stripe invoice.
  async function stillSending(invoiceId: string, stripeInvoiceId: string): Promise<boolean> {
    const row = await loadInvoice(invoiceId);
    return Boolean(row && !row.deleted_at && !NOT_SENDABLE.has(row.payment_status) && row.stripe_invoice_id === stripeInvoiceId);
  }

  // The invoice was paid, deleted, began processing or was re-pointed while this send was making its
  // Stripe invoice. That Stripe invoice is deleted (a draft), or voided if it was finalized after all,
  // so it can never be paid. The exception is a row still sendable and holding it: a twin send (same
  // idempotency key, same Stripe invoice) saved it first and finishes it.
  async function abandonSend(stripe: StripeLike, invoiceId: string, stripeInvoiceId: string): Promise<Reply> {
    const row = await loadInvoice(invoiceId);
    const live = row && !row.deleted_at ? row : null;
    if (!(live && !NOT_SENDABLE.has(live.payment_status) && live.stripe_invoice_id === stripeInvoiceId)) {
      console.warn(`send-invoice: invoice ${invoiceId} changed while it was being sent; withdrawing Stripe invoice ${stripeInvoiceId}`);
      try {
        await voidPayableStripeInvoice(stripe, stripeInvoiceId);
      } catch (err) {
        // It may still be payable (if it was finalized after all), so the reply says so.
        console.error(`send-invoice: could not withdraw Stripe invoice ${stripeInvoiceId} (invoice ${invoiceId}):`, errorMessage(err));
        return fail(502, WITHDRAW_FAILED);
      }
    }
    return (live && unsendable({ id: invoiceId, payment_status: live.payment_status, amount_paid: live.amount_paid })) || fail(409, INVOICE_CHANGED);
  }

  // Inserts the unpaid app row. Two invoices numbered at once can collide on invoice_number; the
  // loser takes the next number. Throws on any other failure, before anything exists in Stripe.
  async function insertAppInvoice(invoiceId: string, job: JobData): Promise<void> {
    const dueDays = job.due_days ?? 7;
    // Calendar dates (invoice date, due date, invoice number) are Louisville dates, not UTC dates.
    const invoiceDate = todayInLouisville(now());
    const dueDate = addDays(invoiceDate, dueDays);
    for (let attempt = 1; ; attempt++) {
      const invoiceNumber = await getNextInvoiceNumber();
      try {
        await db.query(
          `insert into invoices (id, customer_id, job_id, invoice_number, invoice_date, due_date, subtotal, tax, total,
             payment_status, notes)
           values ($1, $2, $3, $4, $5, $6, $7, 0, $7, 'unpaid', $8)`,
          [invoiceId, job.customer_id, job.job_id ?? null, invoiceNumber, invoiceDate, dueDate, job.amount, job.notes ?? null],
        );
        return;
      } catch (err) {
        if (attempt < 3 && uniqueViolation(err, 'invoices_invoice_number_key')) continue;
        throw err;
      }
    }
  }

  // Gives the app invoice exactly one payable Stripe invoice for its current total and saves its id
  // and link on the row.
  async function issueStripeInvoice(
    stripe: StripeLike,
    invoice: AppInvoice,
    line: { description: string; footer?: string; dueDays: number },
    knownCustomer?: string,
  ): Promise<Reply> {
    const cents = Math.round(Number(invoice.total) * 100);
    let stripeCustomer = knownCustomer;
    const customer = async () => (stripeCustomer ??= await ensureStripeCustomer(stripe, invoice.customer_id));
    let draftId: string | null = null; // an unfinalized Stripe invoice of ours to finish
    let needsItem = true;
    let replaces: string | null = null; // a Stripe invoice the new one replaces

    if (invoice.stripe_invoice_id) {
      const storedId = invoice.stripe_invoice_id;
      let current: Awaited<ReturnType<StripeLike['invoices']['retrieve']>> | null;
      try {
        current = await stripe.invoices.retrieve(storedId);
      } catch (err) {
        if (!(isObject(err) && err.code === 'resource_missing')) throw err;
        console.warn(`send-invoice: Stripe invoice ${storedId} unknown to Stripe (invoice ${invoice.id}); creating a new one`);
        current = null;
      }
      const status = current?.status ?? null;
      // A missing total cannot show a change, so the texted invoice is kept.
      const sameTotal = typeof current?.total !== 'number' || current.total === cents;
      if (status === 'paid') return alreadyPaid(invoice.id);
      if (status && PAYABLE_STRIPE_INVOICE.has(status) && sameTotal) {
        const url = invoice.stripe_invoice_url ?? current?.hosted_invoice_url ?? null;
        if (!invoice.stripe_invoice_url && url) {
          await db.query('update invoices set stripe_invoice_url = $1 where id = $2 and stripe_invoice_id = $3', [
            url,
            invoice.id,
            storedId,
          ]);
        }
        return sent(invoice.id, storedId, url);
      }
      if (status === 'draft' && (current?.total === 0 || sameTotal)) {
        draftId = storedId;
        needsItem = current?.total !== cents;
      } else {
        if (status && PAYABLE_STRIPE_INVOICE.has(status)) {
          // The total changed since it was texted: the old link must not stay payable.
          const voided = await voidTextedInvoice('send-invoice', invoice.id, storedId);
          if (typeof voided === 'object') return voided;
          if (voided === 'paid') return alreadyPaid(invoice.id);
        }
        replaces = storedId;
      }
    }

    let stripeInvoiceId: string;
    if (draftId) {
      stripeInvoiceId = draftId;
    } else {
      const created = await stripe.invoices.create(
        {
          customer: await customer(),
          collection_method: 'send_invoice',
          days_until_due: line.dueDays,
          auto_advance: false, // suppress Stripe dunning
          metadata: { app_invoice_id: invoice.id },
          ...(line.footer ? { footer: line.footer } : {}),
        },
        // Same app invoice, same total, same predecessor: the same Stripe invoice.
        { idempotencyKey: `send-invoice-${invoice.id}-${cents}${replaces ? `-replaces-${replaces}` : ''}` },
      );
      if (!created.id) throw new Error('Stripe returned no invoice id');
      stripeInvoiceId = created.id;
      // Saved before finalize; the guard refuses if another send changed the row meanwhile, or if
      // it was paid, deleted or began processing a payment while the draft was being created.
      const { rows } = await db.query(
        `update invoices set stripe_invoice_id = $1, stripe_invoice_url = null
         where id = $2 and stripe_invoice_id is not distinct from $3 and deleted_at is null
           and payment_status not in ('paid', 'processing') and coalesce(amount_paid, 0) = 0
         returning id`,
        [stripeInvoiceId, invoice.id, invoice.stripe_invoice_id],
      );
      if (rows.length === 0) return abandonSend(stripe, invoice.id, stripeInvoiceId);
    }

    // Create the invoice first (empty draft), then attach the line item to it explicitly: Stripe
    // no longer pulls pending items into manual invoices. One line item per Stripe invoice.
    // alc-dud: the row is read again just before finalize (finalizing makes it payable), and a
    // failure here is checked against the row too: record-payment and delete-invoice delete a
    // draft they find, so a Stripe error may only mean the invoice was settled meanwhile.
    let finalized: Awaited<ReturnType<StripeLike['invoices']['finalizeInvoice']>> | null = null;
    try {
      if (needsItem) {
        await stripe.invoiceItems.create(
          { customer: await customer(), invoice: stripeInvoiceId, amount: cents, currency: 'usd', description: line.description },
          { idempotencyKey: `send-invoice-item-${stripeInvoiceId}` },
        );
      }
      if (await stillSending(invoice.id, stripeInvoiceId)) finalized = await stripe.invoices.finalizeInvoice(stripeInvoiceId);
    } catch (err) {
      if (await stillSending(invoice.id, stripeInvoiceId)) throw err;
    }
    if (!finalized) return abandonSend(stripe, invoice.id, stripeInvoiceId);
    const url = finalized.hosted_invoice_url ?? null;
    await db.query('update invoices set stripe_invoice_url = $1 where id = $2 and stripe_invoice_id = $3', [
      url,
      invoice.id,
      stripeInvoiceId,
    ]);
    return sent(invoice.id, stripeInvoiceId, url);
  }

  // Branch A: { invoiceId, jobData, photoPath? } creates the app invoice row, then its Stripe invoice.
  // A retry with the same invoiceId, or any invoiceId for a job that already has a live invoice,
  // continues with that invoice instead of creating another.
  async function sendNewInvoice(stripe: StripeLike, input: Record<string, unknown>): Promise<Reply> {
    const invoiceId = input.invoiceId;
    if (!isUuid(invoiceId)) return fail(400, 'Invalid input: invoiceId must be a UUID');
    const job = input.jobData as JobData;
    const jobId = isUuid(job.job_id) ? job.job_id : null;

    let invoice = (await liveInvoice(invoiceId)) ?? (jobId ? await liveInvoiceForJob(jobId) : undefined);
    const stop = invoice && (unsendable(invoice) ?? (await inAppPaymentUnderway(invoice.id, 'send')));
    if (stop) return stop;

    // Before the row: an unknown customer fails here, and nothing is written.
    const stripeCustomer = await ensureStripeCustomer(stripe, invoice?.customer_id ?? job.customer_id);
    const baseDescription = getServiceLabels(job.service_type) || 'Lawn care service';
    const { itemDescription, footerText } = await buildLineItemDescription(baseDescription, input.photoPath);

    if (!invoice) {
      try {
        await insertAppInvoice(invoiceId, job);
      } catch (err) {
        // Another send for the same job won the race: continue with its invoice.
        if (!(jobId && uniqueViolation(err, ONE_LIVE_PER_JOB))) throw err;
      }
      invoice = (await liveInvoice(invoiceId)) ?? (jobId ? await liveInvoiceForJob(jobId) : undefined);
      if (!invoice) throw new Error('The invoice could not be saved');
      const stopped = unsendable(invoice);
      if (stopped) return stopped;
    }

    return issueStripeInvoice(stripe, invoice, {
      description: itemDescription,
      footer: footerText,
      dueDays: job.due_days ?? 7,
    }, invoice.customer_id === job.customer_id ? stripeCustomer : undefined);
  }

  // Branch B: { existingInvoiceId } (re)sends the Stripe invoice for an existing app invoice.
  async function sendExistingInvoice(stripe: StripeLike, existingInvoiceId: unknown): Promise<Reply> {
    const invoice = isUuid(existingInvoiceId) ? await liveInvoice(existingInvoiceId) : undefined;
    if (!invoice) return fail(404, 'Invoice not found');
    const stop = unsendable(invoice) ?? (await inAppPaymentUnderway(invoice.id, 'send'));
    if (stop) return stop;

    // Line item description: the job's service type, else the notes, else generic.
    let description: string;
    if (invoice.job_service_type) {
      description = getServiceLabels(invoice.job_service_type) || 'Lawn care service';
    } else if (invoice.notes) {
      description = invoice.notes;
    } else {
      description = 'Lawn care service';
    }
    return issueStripeInvoice(stripe, invoice, { description, dueDays: 7 });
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

  // ---------- record-payment and delete-invoice (alc-a3h) ----------
  // The app settles an invoice another way (cash, check, a card or bank payment taken outside the
  // app) or deletes it only through these routes, so the Stripe invoice texted to the customer is
  // voided first and cannot be paid a second time. If Stripe cannot void it, nothing changes.

  const MANUAL_METHODS = new Set(['cash', 'check', 'ach', 'credit_card']);
  const VOID_FAILED = 'Could not cancel the payment link texted for this invoice, so nothing was changed. Please try again.';

  type ManagedInvoice = {
    payment_status: string;
    stripe_invoice_id: string | null;
    deleted_at: Date | null;
    total: number;
    amount_paid: number | null;
    payment_conflict: string | null;
    payment_conflict_note: string | null;
  };

  async function loadInvoice(invoiceId: string): Promise<ManagedInvoice | undefined> {
    const { rows } = await db.query<ManagedInvoice>(
      `select payment_status, stripe_invoice_id, deleted_at, total, amount_paid, payment_conflict, payment_conflict_note
       from invoices where id = $1`,
      [invoiceId],
    );
    return rows[0];
  }

  const cents = (amount: number | null | undefined) => Math.round(Number(amount ?? 0) * 100);

  // alc-dfl: the texted Stripe invoice is paid, but for less than the total, and the webhook has
  // recorded it (flagged underpaid, its amount in amount_paid). That payment is not a second one:
  // the rest of the total can still be recorded.
  const shortPaymentRecorded = (invoice: ManagedInvoice): boolean =>
    invoice.payment_conflict === 'underpaid' &&
    Boolean(invoice.stripe_invoice_id) &&
    (invoice.payment_conflict_note ?? '').includes(paidKey(invoice.stripe_invoice_id!));

  // Voids the invoice's texted Stripe invoice, if it has one. A Reply means stop and send it.
  async function voidTextedInvoice(
    label: string,
    invoiceId: string,
    stripeInvoiceId: string | null,
  ): Promise<StripeInvoiceVoidOutcome | 'none' | Reply> {
    if (!stripeInvoiceId) return 'none';
    const stripe = requireStripe();
    let outcome: StripeInvoiceVoidOutcome;
    try {
      outcome = await voidPayableStripeInvoice(stripe, stripeInvoiceId);
    } catch (err) {
      console.error(`${label}: could not void Stripe invoice ${stripeInvoiceId} (invoice ${invoiceId}):`, errorMessage(err));
      return fail(502, VOID_FAILED);
    }
    if (outcome === 'missing') {
      console.warn(`${label}: Stripe invoice ${stripeInvoiceId} unknown to Stripe (invoice ${invoiceId}); nothing to void`);
    }
    return outcome;
  }

  // alc-mf0: the server cannot cancel a pending bank payment, so it says where that is done.
  // What the 409 says Stacey can do depends on what was refused: recording cash, or texting a link
  // (alc-mf0: a texted link beside a bank payment awaiting verification could be paid twice).
  type Refused = 'record' | 'send';
  const REFUSED_WORDS: Record<Refused, { doing: string; nothing: string }> = {
    record: { doing: 'recording cash', nothing: 'Nothing was recorded.' },
    send: { doing: 'texting a new link', nothing: 'Nothing was sent.' },
  };
  const cardStepError = (a: Refused) =>
    `A card payment for this invoice is waiting for the customer to finish confirming it with their card issuer. Wait for them, or cancel the pending payment in the Stripe dashboard before ${REFUSED_WORDS[a].doing} (this app cannot cancel it). ${REFUSED_WORDS[a].nothing}`;
  const bankVerifyError = (a: Refused) =>
    `A bank payment for this invoice is waiting for the customer to verify their bank account. Wait for them to verify it, or cancel the pending payment in the Stripe dashboard before ${REFUSED_WORDS[a].doing} (this app cannot cancel it). ${REFUSED_WORDS[a].nothing}`;

  // alc-yk8: a card or bank payment taken in the app can be further along at Stripe than the webhook
  // has told the invoice (the popup closed mid-charge, the page reloaded, a bank account waiting on
  // microdeposits). Recording cash, or texting a payable link, then would be a second payment. A Reply means stop and send it.
  async function inAppPaymentUnderway(invoiceId: string, refused: Refused = 'record'): Promise<Reply | null> {
    const { rows } = await db.query<{ stripe_payment_intent_id: string | null }>(
      'select stripe_payment_intent_id from invoices where id = $1',
      [invoiceId],
    );
    const intentId = rows[0]?.stripe_payment_intent_id;
    if (!intentId) return null;
    const stripe = requireStripe();
    let current: { status: string; payment_method_types?: string[] };
    try {
      current = await stripe.paymentIntents.retrieve(intentId);
    } catch (err) {
      // Unknown to Stripe (e.g. an id imported from another Stripe mode): it never took money here.
      if (isObject(err) && err.code === 'resource_missing') return null;
      console.error(`${refused === 'send' ? 'send-invoice' : 'record-payment'}: could not check payment intent (invoice ${invoiceId}):`, errorMessage(err));
      return fail(502, 'Could not check the card or bank payment taken for this invoice with Stripe, so ' + REFUSED_WORDS[refused].nothing.toLowerCase().replace('.', '') + '. Please try again.');
    }
    if (current.status === 'succeeded') {
      return fail(409, 'Stripe has already taken a card or bank payment for this invoice. It changes to Paid when Stripe confirms it. ' + REFUSED_WORDS[refused].nothing);
    }
    if (current.status === 'requires_action') {
      return fail(409, current.payment_method_types?.includes('us_bank_account') ? bankVerifyError(refused) : cardStepError(refused));
    }
    if (IN_PROGRESS.has(current.status)) {
      return fail(409, 'A card or bank payment for this invoice is still going through Stripe. ' + REFUSED_WORDS[refused].nothing);
    }
    return null;
  }

  r.add(
    'POST',
    '/api/stripe/record-payment',
    async (ctx) => {
      const { invoiceId, paymentMethod } = isObject(ctx.body) ? ctx.body : {};
      if (!invoiceId) return fail(400, 'invoiceId is required');
      if (typeof paymentMethod !== 'string' || !MANUAL_METHODS.has(paymentMethod)) {
        return fail(400, 'paymentMethod must be cash, check, ach or credit_card');
      }
      if (!isUuid(invoiceId)) return fail(404, 'Invoice not found');
      const invoice = await loadInvoice(invoiceId);
      if (!invoice || invoice.deleted_at) return fail(404, 'Invoice not found');
      if (invoice.payment_status === 'paid') return fail(400, 'Invoice already paid');
      if (invoice.payment_status === 'processing') return fail(409, 'A payment for this invoice is already processing');
      if (invoice.payment_status === 'refunded') return fail(409, 'Invoice was refunded');
      const underway = await inAppPaymentUnderway(invoiceId);
      if (underway) return underway;

      const voided = await voidTextedInvoice('record-payment', invoiceId, invoice.stripe_invoice_id);
      if (typeof voided === 'object') return voided;
      if (voided === 'paid' && !shortPaymentRecorded(invoice)) {
        return fail(409, `${ALREADY_PAID_BY_LINK} Nothing was recorded.`);
      }

      // alc-dfl: part of the total was already paid through Stripe (an underpaid payment). This
      // payment is the rest: amount_paid becomes the total, a note line records the split, and the
      // underpaid flag is cleared now that the invoice is paid.
      const totalCents = cents(invoice.total);
      const stripeCents = cents(invoice.amount_paid);
      const params: unknown[] = [invoiceId, paymentMethod, now().toISOString(), invoice.stripe_invoice_id, invoice.amount_paid];
      let settle = '';
      if (stripeCents > 0) {
        params.push(
          `${todayInLouisville(now())}: Remaining ${dollars(totalCents - stripeCents)} paid by ${METHOD_LABELS[paymentMethod]}. ` +
            `With ${dollars(stripeCents)} paid through Stripe, the ${dollars(totalCents)} total is paid.`,
        );
        settle = `, payment_conflict_note = ${appendNote(`$${params.length}`)}`;
      }
      if (stripeCents > 0 || invoice.payment_conflict === 'underpaid') {
        settle += `, payment_conflict = case when payment_conflict = 'underpaid' then null else payment_conflict end`;
      }

      // The state checked above is repeated in the UPDATE: a webhook may have settled the invoice
      // (or recorded another short payment) while Stripe was being called, and its record wins. The
      // Stripe invoice must also be the one just voided or deleted (alc-dud): a send may have saved a
      // new one meanwhile, which this request never saw, and marking the row paid would leave that
      // one payable.
      const { rows } = await db.query(
        `update invoices set payment_status = 'paid', payment_method = $2, paid_at = $3, amount_paid = total${settle}
         where id = $1 and payment_status in ('unpaid', 'failed') and deleted_at is null
           and stripe_invoice_id is not distinct from $4 and amount_paid is not distinct from $5
         returning id`,
        params,
      );
      if (rows.length === 0) {
        return fail(409, 'This invoice changed while the payment was being recorded. Reload and check it.');
      }
      return { status: 200, json: { success: true, invoiceId, stripe_invoice: voided } };
    },
    { auth: true },
  );

  r.add(
    'POST',
    '/api/stripe/delete-invoice',
    async (ctx) => {
      const { invoiceId } = isObject(ctx.body) ? ctx.body : {};
      if (!invoiceId) return fail(400, 'invoiceId is required');
      if (!isUuid(invoiceId)) return fail(404, 'Invoice not found');
      const invoice = await loadInvoice(invoiceId);
      if (!invoice) return fail(404, 'Invoice not found');
      // Already deleted: its link was voided then (or it predates this route; nothing to redo).
      if (invoice.deleted_at) return { status: 200, json: { success: true, invoiceId, stripe_invoice: 'none' } };

      const voided = await voidTextedInvoice('delete-invoice', invoiceId, invoice.stripe_invoice_id);
      if (typeof voided === 'object') return voided;
      // Paid in Stripe but not yet in the app: deleting would lose the payment record.
      if (voided === 'paid' && invoice.payment_status !== 'paid') {
        return fail(409, 'The customer already paid this invoice through the texted payment link, so it was not deleted.');
      }

      // Only if the row still holds the Stripe invoice handled above (alc-dud): a send may have saved
      // a new one meanwhile, and deleting the row would leave that one payable.
      const { rows } = await db.query(
        `update invoices set deleted_at = $2
         where id = $1 and deleted_at is null and stripe_invoice_id is not distinct from $3
         returning id`,
        [invoiceId, now().toISOString(), invoice.stripe_invoice_id],
      );
      if (rows.length === 0 && !(await loadInvoice(invoiceId))?.deleted_at) {
        return fail(409, 'This invoice changed while it was being deleted. Reload and check it.');
      }
      return { status: 200, json: { success: true, invoiceId, stripe_invoice: voided } };
    },
    { auth: true },
  );

  // ---------- record-refund (alc-dfl) ----------
  // Stacey refunded a duplicate payment (in Stripe, or by hand). This clears the paid-twice flag and
  // adds a dated line, with her note, to payment_conflict_note. The earlier lines stay: they are the
  // history, and a re-delivered Stripe event that names the same payment still finds its line and
  // does not raise the flag again. The invoice's own payment record is not changed. No Stripe call.
  const REFUND_NOTE_MAX = 500;

  // The flags still true once paid_twice is cleared. link_open needs the note to record a failed
  // void AND Stripe to say the texted invoice can still be paid now (open or uncollectible): a paid,
  // void or unknown invoice is never flagged, whatever the note says. A Stripe error throws, so the
  // refund is refused rather than guessed. With no Stripe client the note alone decides.
  async function remainingConflict(row: ManagedInvoice): Promise<'link_open' | 'underpaid' | null> {
    const note = row.payment_conflict_note ?? '';
    const sid = row.stripe_invoice_id;
    if (sid && note.includes(` ${sid} could not be voided`)) {
      if (!config.stripe || !deps.stripe) return 'link_open';
      let status: string | null | undefined;
      try {
        ({ status } = await deps.stripe.invoices.retrieve(sid));
      } catch (err) {
        if (!(isObject(err) && err.code === 'resource_missing')) throw err;
        status = null;
      }
      if (status && PAYABLE_STRIPE_INVOICE.has(status)) return 'link_open';
    }
    const owed = ['unpaid', 'failed', 'processing'].includes(row.payment_status) && !row.deleted_at;
    if (owed && cents(row.amount_paid) > 0 && cents(row.amount_paid) < cents(row.total)) return 'underpaid';
    return null;
  }

  r.add(
    'POST',
    '/api/stripe/record-refund',
    async (ctx) => {
      const { invoiceId, note } = isObject(ctx.body) ? ctx.body : {};
      if (!invoiceId) return fail(400, 'invoiceId is required');
      if (note !== undefined && note !== null && typeof note !== 'string') return fail(400, 'note must be text');
      // One line per entry in the note column, so the note is kept on one line.
      const text = typeof note === 'string' ? note.replace(/\s+/g, ' ').trim() : '';
      if (text.length > REFUND_NOTE_MAX) return fail(400, `note must be at most ${REFUND_NOTE_MAX} characters`);
      if (!isUuid(invoiceId)) return fail(404, 'Invoice not found');

      const line = `${todayInLouisville(now())}: Refund recorded.${text ? ` ${text}` : ''}`;
      // alc-85m: the column holds only the highest-ranked flag, so a lower one (link_open, underpaid)
      // may have been hiding under paid_twice. It is worked out again from the invoice itself rather
      // than cleared: underpaid while part of the total is paid and the rest still owed; link_open
      // while the note records a failed void and Stripe says the texted invoice is still payable.
      const row = await loadInvoice(invoiceId);
      if (!row) return fail(404, 'Invoice not found');
      if (row.payment_conflict !== 'paid_twice') {
        return fail(409, 'This invoice is not flagged as paid twice, so there is no refund to record.');
      }
      let remaining: Awaited<ReturnType<typeof remainingConflict>>;
      try {
        remaining = await remainingConflict(row);
      } catch (err) {
        console.error(`record-refund: could not check the texted Stripe invoice (invoice ${invoiceId}):`, errorMessage(err));
        return fail(502, 'Could not check the payment link texted for this invoice with Stripe, so the refund was not recorded. Please try again.');
      }
      const { rows } = await db.query(
        `update invoices set payment_conflict = $3, payment_conflict_note = ${appendNote('$2')}
         where id = $1 and payment_conflict = 'paid_twice'
         returning id`,
        [invoiceId, line, remaining],
      );
      if (rows.length === 0) return fail(409, 'This invoice changed while the refund was being recorded. Reload and check it.');
      return { status: 200, json: { success: true, invoiceId } };
    },
    { auth: true },
  );

  // ---------- webhook ----------

  // Guard conditions are checked in the UPDATE itself, not read first. Resolves to rows updated.
  //   paymentIntentId: the invoice holds no intent yet or this one (an old or abandoned intent's
  //     events cannot change it).
  //   notPaid: never touch a settled (paid or refunded) invoice (a late or reordered event cannot
  //     pull it back).
  //   payable: only an unpaid, failed or processing invoice that is not deleted can be paid; a
  //     payment for any other is a conflict (see recordConflict), never an overwrite.
  //   minTotalCents: the amount collected covers the invoice total.
  type Guard = { paymentIntentId?: string | null; notPaid?: boolean; payable?: boolean; minTotalCents?: number };
  const markInvoice = async (id: string, set: Record<string, unknown>, guard?: Guard): Promise<number> => {
    const keys = Object.keys(set);
    const params: unknown[] = [id, ...keys.map((k) => set[k])];
    let where = 'id = $1';
    if (guard?.paymentIntentId !== undefined) {
      params.push(guard.paymentIntentId);
      where += ` and (stripe_payment_intent_id is null or stripe_payment_intent_id = $${params.length})`;
    }
    if (guard?.notPaid) where += ` and payment_status not in ('paid', 'refunded')`;
    if (guard?.payable) where += ` and payment_status in ('unpaid', 'failed', 'processing') and deleted_at is null`;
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

  // alc-mf0: a bank payment waits for microdeposit verification, which takes days and sends no other
  // event. Stored in stripe_payment_status so the app still knows after a reload and hides Text
  // Invoice and Collect Payment (Mark Paid stays; the server refuses it with an explanation while
  // Stripe has the payment open). Only an unsettled invoice whose status is still
  // 'intent created' moves, so a late event never overwrites processing, failed or succeeded; the
  // payment_failed that follows a failed verification replaces it. Cards never wait days: ignored.
  async function onBankVerification(invoiceId: string, paymentIntentId: string | null, pi: PaymentIntentObject): Promise<void> {
    if (!paymentIntentId || !pi.payment_method_types?.includes('us_bank_account')) return;
    await db.query(
      `update invoices set stripe_payment_status = 'requires_action'
       where id = $1 and stripe_payment_intent_id = $2 and deleted_at is null
         and payment_status in ('unpaid', 'failed')
         and (stripe_payment_status is null
              or stripe_payment_status in ('requires_payment_method', 'requires_confirmation', 'requires_action'))`,
      [invoiceId, paymentIntentId],
    );
  }

  // alc-mf0: the pending bank payment was canceled (the 409 tells Stacey to do that in Stripe). Its
  // own intent only: the waiting state clears so the page offers payment actions again.
  async function onIntentCanceled(invoiceId: string, paymentIntentId: string | null): Promise<void> {
    if (!paymentIntentId) return;
    await db.query(
      `update invoices set stripe_payment_status = 'canceled'
       where id = $1 and stripe_payment_intent_id = $2 and stripe_payment_status = 'requires_action'`,
      [invoiceId, paymentIntentId],
    );
  }

  async function onPaymentIntent(
    stripe: StripeLike,
    type: string,
    pi: PaymentIntentObject,
    set: Record<string, unknown>,
  ): Promise<void> {
    const invoiceId = pi.metadata?.invoiceId;
    if (!isUuid(invoiceId)) return;
    const paymentIntentId = typeof pi.id === 'string' ? pi.id : null;
    if (type === 'payment_intent.succeeded') return onPaymentSucceeded(stripe, invoiceId, paymentIntentId, pi, set);
    if (type === 'payment_intent.requires_action') return onBankVerification(invoiceId, paymentIntentId, pi);
    if (type === 'payment_intent.canceled') return onIntentCanceled(invoiceId, paymentIntentId);
    const updated = await markInvoice(invoiceId, set, { paymentIntentId, notPaid: true });
    if (updated === 0) {
      console.warn(`stripe webhook ${type} updated no invoice (invoice ${invoiceId}, payment intent ${paymentIntentId})`);
    }
  }

  // ---------- payment conflicts (alc-a3h) ----------
  // A Stripe payment for an invoice that is already settled (paid another way, refunded, deleted)
  // or that does not cover the total never overwrites the row. It is recorded in payment_conflict
  // and payment_conflict_note instead, and the app shows it on the invoice page.

  type PaymentRow = {
    payment_status: string;
    payment_method: string | null;
    stripe_payment_status: string | null;
    stripe_payment_intent_id: string | null;
    deleted_at: Date | null;
    total: number;
  };
  /** One Stripe payment, as a webhook event describes it. */
  type StripePayment = {
    ref: string; // its Stripe id: Stripe invoice, checkout session or payment intent
    source: string; // how the note names it, e.g. "Stripe invoice in_123"
    cents: number;
    method: string; // credit_card or ach
    paymentIntentId: string | null;
  };
  // link_open (alc-0xd): the payment settled the invoice but its texted Stripe invoice could not be
  // voided. Ranked for the one kind the row shows: paid_twice > link_open > underpaid.
  // paidCents (alc-dfl): an underpaid payment's amount, added to amount_paid so the rest can be
  // recorded in cash (record-payment) and the amounts add up.
  type Conflict = { kind: 'paid_twice' | 'underpaid' | 'link_open'; note: string; paidCents?: number };

  const METHOD_LABELS: Record<string, string> = { cash: 'cash', check: 'check', credit_card: 'card', ach: 'bank transfer' };
  const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

  async function readPaymentRow(invoiceId: string): Promise<PaymentRow | undefined> {
    const { rows } = await db.query<PaymentRow>(
      `select payment_status, payment_method, stripe_payment_status, stripe_payment_intent_id, deleted_at, total
       from invoices where id = $1`,
      [invoiceId],
    );
    return rows[0];
  }

  // Why this payment could not settle the row: 'same' when the row already records this very Stripe
  // payment (a re-delivered event), a conflict, or null when the row explains nothing.
  function conflictFor(row: PaymentRow, p: StripePayment): Conflict | 'same' | null {
    let reason: string | null = null;
    if (row.deleted_at) reason = 'was deleted in the app';
    else if (row.payment_status === 'refunded') reason = 'was already refunded';
    else if (row.payment_status === 'paid') {
      const sameStripePayment =
        row.stripe_payment_status === 'succeeded' &&
        (row.payment_method === 'credit_card' || row.payment_method === 'ach') &&
        row.stripe_payment_intent_id === p.paymentIntentId;
      if (sameStripePayment) return 'same';
      reason = `was already paid by ${METHOD_LABELS[row.payment_method ?? ''] ?? 'another payment'}`;
    }
    const paid = `${p.source} paid ${dollars(p.cents)}`;
    if (reason) {
      return { kind: 'paid_twice', note: `${paid} by ${METHOD_LABELS[p.method] ?? 'card'}, but this invoice ${reason}. Refund needed.` };
    }
    const totalCents = Math.round(Number(row.total) * 100);
    if (p.cents < totalCents) {
      return {
        kind: 'underpaid',
        note: `${paid}, less than the ${dollars(totalCents)} total. Not marked paid; review needed.`,
        paidCents: p.cents,
      };
    }
    return null;
  }

  // Adds one dated note line per conflict; a line whose note already holds `key` is not added again
  // (a re-delivered event adds nothing). The row keeps the higher-ranked kind (see Conflict).
  // An underpaid payment's amount is added to amount_paid in the same guarded statement, so a
  // re-delivered event never counts it twice, and only while the invoice is still owed.
  async function recordConflict(invoiceId: string, conflict: Conflict, key: string): Promise<void> {
    const line = `${todayInLouisville(now())}: ${conflict.note}`;
    await db.query(
      `update invoices set
         payment_conflict = case
           when array_position(array['underpaid', 'link_open', 'paid_twice'], payment_conflict)
                >= array_position(array['underpaid', 'link_open', 'paid_twice'], $2::text)
             then payment_conflict else $2 end,
         payment_conflict_note = case when coalesce(payment_conflict_note, '') = '' then $3
                                      else payment_conflict_note || E'\\n' || $3 end,
         amount_paid = case
           when $5::int > 0 and payment_status in ('unpaid', 'failed', 'processing') and deleted_at is null
             then coalesce(amount_paid, 0) + $5::int / 100.0
           else amount_paid end
       where id = $1 and strpos(coalesce(payment_conflict_note, ''), $4) = 0`,
      [invoiceId, conflict.kind, line, key, conflict.paidCents ?? 0],
    );
  }

  // alc-dfl: appends one dated line to payment_conflict_note.
  const appendNote = (param: string) =>
    `case when coalesce(payment_conflict_note, '') = '' then ${param} else payment_conflict_note || E'\\n' || ${param} end`;
  const paidKey = (ref: string) => ` ${ref} paid `;

  // ---------- alc-0xd: a payment the webhook records voids the texted Stripe invoice ----------
  // A card or bank payment taken in the app (payment_intent.succeeded, checkout.session.completed)
  // that settles the invoice leaves the Stripe invoice texted to the customer payable, so it is
  // voided here, with the helper record-payment uses. Unlike record-payment, the webhook cannot
  // refuse: Stripe already took the money and the row is already paid. So a failed void never
  // changes the row; it is logged by ids and Stripe's error code (never Stripe's message or the
  // event), and flagged link_open on the invoice for Aaron to void it in Stripe.
  // It runs when the payment settles the row and again when that same payment is re-delivered,
  // so an event retried after a crash (or a failed flag write) between the two still voids it; a
  // Stripe invoice already void is left alone. invoice.paid never calls it: that event is the
  // texted invoice being paid.
  async function withdrawTextedInvoice(stripe: StripeLike, type: string, invoiceId: string, ref: string): Promise<void> {
    const row = await loadInvoice(invoiceId);
    const stripeInvoiceId = row?.stripe_invoice_id;
    if (!stripeInvoiceId) return;
    let outcome: StripeInvoiceVoidOutcome;
    try {
      outcome = await voidPayableStripeInvoice(stripe, stripeInvoiceId);
    } catch (err) {
      const code = isObject(err) && typeof err.code === 'string' && /^[a-z_]{1,64}$/.test(err.code) ? err.code : 'unknown';
      console.error(
        `stripe webhook ${type}: could not void texted Stripe invoice ${stripeInvoiceId} (invoice ${invoiceId}, ${ref}, code ${code}); flagged link_open`,
      );
      await recordConflict(
        invoiceId,
        {
          kind: 'link_open',
          note: `Payment ${ref} settled this invoice, but its texted Stripe invoice ${stripeInvoiceId} could not be voided. Void it in Stripe so the customer cannot pay twice.`,
        },
        ` ${stripeInvoiceId} could not be voided`,
      );
      return;
    }
    if (outcome === 'missing') {
      console.warn(`stripe webhook ${type}: texted Stripe invoice ${stripeInvoiceId} unknown to Stripe (invoice ${invoiceId}); nothing to void`);
    } else if (outcome === 'paid') {
      // The customer paid the texted link as well; its invoice.paid event flags the invoice paid twice.
      console.warn(`stripe webhook ${type}: texted Stripe invoice ${stripeInvoiceId} is paid too (invoice ${invoiceId}, ${ref})`);
      return;
    }
    // alc-dfl: the texted link can no longer be paid, so a link_open flag for it (an earlier void
    // that failed) is cleared, with a note line. Any other flag (paid_twice) stays.
    const done = outcome === 'voided' || outcome === 'already_void' ? 'is now void' : 'can no longer be paid';
    await db.query(
      `update invoices set payment_conflict = null, payment_conflict_note = ${appendNote('$3')}
       where id = $1 and stripe_invoice_id = $2 and payment_conflict = 'link_open'`,
      [invoiceId, stripeInvoiceId, `${todayInLouisville(now())}: Texted Stripe invoice ${stripeInvoiceId} ${done}.`],
    );
  }

  // invoice.paid and checkout.session.completed: pay a payable invoice the payment covers, else
  // record why not (a re-delivery of the payment already recorded is silent). With `withdraw`
  // (any payment other than the texted Stripe invoice itself), the texted invoice is then voided.
  async function applyStripePayment(
    type: string,
    invoiceId: string,
    p: StripePayment,
    set: Record<string, unknown>,
    withdraw?: StripeLike,
  ): Promise<void> {
    const updated = await markInvoice(invoiceId, set, { payable: true, minTotalCents: p.cents });
    if (updated > 0) {
      if (withdraw) await withdrawTextedInvoice(withdraw, type, invoiceId, p.ref);
      return;
    }
    const row = await readPaymentRow(invoiceId);
    const conflict = row ? conflictFor(row, p) : null;
    if (conflict === 'same') {
      if (withdraw) await withdrawTextedInvoice(withdraw, type, invoiceId, p.ref);
      return;
    }
    if (!conflict) {
      console.warn(`stripe webhook ${type} updated no invoice (invoice ${invoiceId}, ${p.ref})`);
      return;
    }
    await recordConflict(invoiceId, conflict, paidKey(p.ref));
    console.warn(
      conflict.kind === 'paid_twice'
        ? `possible duplicate payment, review for refund (${type}, invoice ${invoiceId}, ${p.ref})`
        : `stripe payment below invoice total (${type}, invoice ${invoiceId}, ${p.ref})`,
    );
  }

  // A succeeded intent marks a payable invoice paid and records its own intent id, even if a newer
  // intent was stored since (the money was collected), as long as it covers the invoice total.
  // When nothing is updated, the row says why: already settled (silent for the same intent
  // re-delivered; otherwise flagged paid twice with a review line), or paid less than the total.
  // Settled by this intent (now, or re-delivered), the texted Stripe invoice is voided (alc-0xd).
  async function onPaymentSucceeded(
    stripe: StripeLike,
    invoiceId: string,
    paymentIntentId: string | null,
    pi: PaymentIntentObject,
    set: Record<string, unknown>,
  ): Promise<void> {
    const receivedCents = Number(pi.amount_received ?? pi.amount ?? 0);
    const updated = await markInvoice(
      invoiceId,
      paymentIntentId ? { ...set, stripe_payment_intent_id: paymentIntentId } : set,
      { payable: true, minTotalCents: receivedCents },
    );
    const type = 'payment_intent.succeeded';
    const ref = paymentIntentId ?? 'unknown payment intent';
    if (updated > 0) return withdrawTextedInvoice(stripe, type, invoiceId, ref);

    const row = await readPaymentRow(invoiceId);
    const conflict = row
      ? conflictFor(row, { ref, source: `Payment ${ref}`, cents: receivedCents, method: String(set.payment_method), paymentIntentId })
      : null;
    if (conflict === 'same') return withdrawTextedInvoice(stripe, type, invoiceId, ref);
    if (conflict) await recordConflict(invoiceId, conflict, paidKey(ref));
    if (row && conflict?.kind === 'paid_twice') {
      console.warn(
        `possible duplicate payment, review for refund (invoice ${invoiceId}, stored payment intent ${row.stripe_payment_intent_id}, event payment intent ${paymentIntentId})`,
      );
      return;
    }
    if (conflict?.kind === 'underpaid') {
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
    const cents = Number(inv.amount_paid ?? 0);

    await applyStripePayment(
      'invoice.paid',
      appInvoiceId,
      { ref: String(inv.id), source: `Stripe invoice ${inv.id}`, cents, method: paymentMethod, paymentIntentId },
      {
        payment_status: 'paid',
        stripe_payment_status: 'succeeded',
        paid_at: paidAt,
        amount_paid: cents / 100,
        payment_method: paymentMethod,
        stripe_payment_intent_id: paymentIntentId,
      },
    );
  }

  async function onCheckoutCompleted(stripe: StripeLike, session: CheckoutSessionObject): Promise<void> {
    const invoiceId = session.metadata?.invoiceId;
    if (!isUuid(invoiceId) || session.payment_status !== 'paid') return;
    const cents = Number(session.amount_total ?? 0);
    const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : null;
    await applyStripePayment(
      'checkout.session.completed',
      invoiceId,
      { ref: String(session.id), source: `Checkout session ${session.id}`, cents, method: 'credit_card', paymentIntentId },
      {
        payment_status: 'paid',
        stripe_payment_status: 'succeeded',
        paid_at: new Date().toISOString(),
        amount_paid: cents / 100,
        payment_method: 'credit_card',
        ...(paymentIntentId ? { stripe_payment_intent_id: paymentIntentId } : {}),
      },
      stripe,
    );
  }

  // Unlike supabase-js, a failed DB write throws here, so Stripe gets a 500 and retries the event.
  async function handleEvent(stripe: StripeLike, event: { type: string; data: { object: unknown } }): Promise<void> {
    const object = event.data.object;
    switch (event.type) {
      case 'payment_intent.succeeded': {
        const pi = object as PaymentIntentObject;
        await onPaymentIntent(stripe, event.type, pi, {
          payment_status: 'paid',
          stripe_payment_status: 'succeeded',
          paid_at: new Date().toISOString(),
          amount_paid: pi.amount / 100,
          payment_method: pi.payment_method_types?.[0] === 'us_bank_account' ? 'ach' : 'credit_card',
        });
        break;
      }
      case 'payment_intent.canceled':
      case 'payment_intent.requires_action':
        await onPaymentIntent(stripe, event.type, object as PaymentIntentObject, {});
        break;
      case 'payment_intent.processing':
        await onPaymentIntent(stripe, event.type, object as PaymentIntentObject, {
          payment_status: 'processing',
          stripe_payment_status: 'processing',
        });
        break;
      case 'payment_intent.payment_failed':
        await onPaymentIntent(stripe, event.type, object as PaymentIntentObject, {
          payment_status: 'failed',
          stripe_payment_status: 'failed',
        });
        break;
      case 'checkout.session.completed':
        await onCheckoutCompleted(stripe, object as CheckoutSessionObject);
        break;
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
