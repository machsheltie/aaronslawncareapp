// alc-34e: "Won — Add to Schedule" in My Day. One request turns a quote visit (a prospect) into a
// customer and their first service job, and closes the quote visit, all in one transaction. Before
// this the app made three separate calls, so weak signal part-way left a customer with no job, and
// tapping again made a second customer.
//
// Idempotent per quote visit: the visit records the customer and job it became
// (converted_customer_id, converted_job_id), and a repeat request returns those instead of creating
// more. The visit row is locked (SELECT ... FOR UPDATE) first, so two requests at once queue up and
// the second sees the first one's result.
import type { Db, TxDb } from '../db.ts';
import { HttpError, type Router } from '../http/router.ts';
import { CLIENT_CLASSES, isPgError } from '../query/routes.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PROPERTY_SIZES = new Set(['small', 'medium', 'large', 'not_sure']);
// Quote visits still open; a cancelled or already-closed one is not converted.
const OPEN_STATUSES = new Set(['scheduled', 'in_progress']);
const MAX_TEXT = 1000;

type CustomerInput = {
  name: string;
  phone: string;
  property_address: string;
  property_city: string | null;
  property_state: string | null;
  property_zip: string | null;
  email: string | null;
  property_size: string | null;
};

type JobInput = {
  service_type: string;
  scheduled_date: string;
  estimated_price: number | null;
  notes: string | null;
};

type Row = Record<string, unknown>;

const bad = (message: string) => new HttpError(400, 'BAD_REQUEST', message);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function requiredText(o: Record<string, unknown>, key: string, label: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v.trim() === '') throw bad(`${label} is required`);
  if (v.length > MAX_TEXT) throw bad(`${label} is too long`);
  return v.trim();
}

// Optional text: absent, null or blank is stored as null.
function optionalText(o: Record<string, unknown>, key: string, label: string): string | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw bad(`${label} must be text`);
  if (v.length > MAX_TEXT) throw bad(`${label} is too long`);
  return v.trim() === '' ? null : v.trim();
}

function parseBody(body: unknown): { customer: CustomerInput; job: JobInput } {
  if (!isObject(body) || !isObject(body.customer) || !isObject(body.job)) {
    throw bad('Body must have a customer and a job');
  }
  const c = body.customer;
  const j = body.job;

  const propertySize = optionalText(c, 'property_size', 'Property size');
  if (propertySize !== null && !PROPERTY_SIZES.has(propertySize)) throw bad('Property size is not one of the choices');

  const scheduledDate = requiredText(j, 'scheduled_date', 'First service date');
  if (!DATE_RE.test(scheduledDate)) throw bad('First service date must be YYYY-MM-DD');

  const price = j.estimated_price;
  if (price !== undefined && price !== null && (typeof price !== 'number' || !Number.isFinite(price) || price < 0)) {
    throw bad('Price must be a number of dollars');
  }

  return {
    customer: {
      name: requiredText(c, 'name', 'Customer name'),
      phone: requiredText(c, 'phone', 'Phone'),
      property_address: requiredText(c, 'property_address', 'Property address'),
      property_city: optionalText(c, 'property_city', 'City'),
      property_state: optionalText(c, 'property_state', 'State'),
      property_zip: optionalText(c, 'property_zip', 'ZIP'),
      email: optionalText(c, 'email', 'Email'),
      property_size: propertySize,
    },
    job: {
      service_type: requiredText(j, 'service_type', 'Service'),
      scheduled_date: scheduledDate,
      estimated_price: typeof price === 'number' ? price : null,
      notes: optionalText(j, 'notes', 'Notes'),
    },
  };
}

async function one(tx: Db, text: string, params: unknown[]): Promise<Row | null> {
  return (await tx.query<Row>(text, params)).rows[0] ?? null;
}

async function convert(tx: Db, id: string, body: unknown) {
  const visit = await one(
    tx,
    `select id, job_type, status, deleted_at, converted_customer_id, converted_job_id
       from jobs where id = $1 for update`,
    [id],
  );
  if (!visit) throw new HttpError(404, 'NOT_FOUND', 'Quote visit not found');
  if (visit.job_type !== 'quote_visit') throw new HttpError(400, 'NOT_A_QUOTE_VISIT', 'Only a quote visit can be converted');

  // Already converted (a retry, or a second tap): the first result, nothing new.
  if (visit.converted_customer_id) {
    const customer = await one(tx, 'select * from customers where id = $1', [visit.converted_customer_id]);
    const job = visit.converted_job_id ? await one(tx, 'select * from jobs where id = $1', [visit.converted_job_id]) : null;
    return { customer, job };
  }

  // Checked only now: a retry whose body is no longer valid still gets the first result, above.
  const input = parseBody(body);
  if (visit.deleted_at) throw new HttpError(404, 'NOT_FOUND', 'Quote visit not found');
  if (!OPEN_STATUSES.has(visit.status as string)) {
    throw new HttpError(409, 'QUOTE_VISIT_CLOSED', `This quote visit is already ${visit.status}, so it can't be converted`);
  }

  const c = input.customer;
  const customer = await one(
    tx,
    `insert into customers (name, phone, property_address, property_city, property_state, property_zip, email, property_size)
     values ($1, $2, $3, coalesce($4, 'Louisville'), coalesce($5, 'KY'), $6, $7, $8) returning *`,
    [c.name, c.phone, c.property_address, c.property_city, c.property_state, c.property_zip, c.email, c.property_size],
  );
  const j = input.job;
  const job = await one(
    tx,
    `insert into jobs (customer_id, service_type, scheduled_date, estimated_price, notes, job_type, status)
     values ($1, $2, $3, $4, $5, 'service', 'scheduled') returning *`,
    [customer!.id, j.service_type, j.scheduled_date, j.estimated_price, j.notes],
  );
  await tx.query(
    `update jobs set status = 'completed', actual_end_time = coalesce(actual_end_time, now()),
            converted_customer_id = $2, converted_job_id = $3
      where id = $1`,
    [id, customer!.id, job!.id],
  );
  return { customer, job };
}

export function registerQuoteVisitRoutes(r: Router, deps: { db: TxDb }): void {
  r.add(
    'POST',
    '/api/quote-visits/:id/convert',
    async (ctx) => {
      const id = ctx.params.id;
      if (!UUID_RE.test(id)) throw new HttpError(404, 'NOT_FOUND', 'Quote visit not found');
      try {
        const data = await deps.db.transaction((tx) => convert(tx, id, ctx.body));
        return { status: 200, json: { data } };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        // A deadlock or serialization failure (class 40) is the database's, not the request's: the
        // transaction rolled back, so asking again is safe.
        if (isPgError(e) && e.code.startsWith('40')) {
          console.error('quote visit convert rolled back:', e.code);
          throw new HttpError(503, 'DB_UNAVAILABLE', 'Database unavailable');
        }
        // A value the database refused (an impossible date, a price too large): the request's fault.
        if (isPgError(e) && CLIENT_CLASSES.has(e.code.slice(0, 2))) throw new HttpError(400, e.code, e.message);
        console.error('quote visit convert failed:', e);
        throw new HttpError(503, 'DB_UNAVAILABLE', 'Database unavailable');
      }
    },
    { auth: true },
  );
}
