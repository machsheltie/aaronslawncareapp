# Railway App Switchover (Phases B–D) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move Aaron's business app off Supabase onto the Railway server. That means the business tables and the imported backup data, file storage in a Railway bucket, Stripe endpoints, and a browser client (`src/lib/api.ts`) that replaces supabase-js. It ends with the production go-live.

**Architecture:**
- `app/server/` (Phase A, live) gains a business-schema migration, a dump importer script, raw-body routes for uploads, S3 storage routes and Stripe routes.
- The React app swaps supabase-js for a small thenable query builder that posts to `/api/query`. It also gets an auth client against `/api/auth/*`, and same-origin calls through a Netlify `/api/*` proxy.

**Tech Stack:**
- Server: Node 24 with TypeScript type stripping, `node:http`, `pg`, `bcryptjs`, `stripe` (API version `2023-10-16`), and PGlite for tests.
- App: Vite, React 18, TanStack Query, vitest (new).

**Spec:**
- `docs/RAILWAY_MIGRATION_HANDOFF.md`: target design, risks and owner decisions.
- `docs/superpowers/specs/2026-12-01-supabase-usage-catalog.md`: the exact supabase-js surface the app uses. The replacement covers this and nothing more.
- Phase A plan: `docs/superpowers/plans/2026-12-01-railway-server-foundation.md`.

## Global Constraints

- **Never touch Supabase:** never restore, upgrade or pay for the Supabase project, and never call its API. `app/supabase/` stays as source to port, until Task 9 archives it.
- **The backup dump** (`../aaronslawncarebackup/*.backup`) holds real customer data:
  - never commit it, copy it into the repo, or paste its rows into a test, log or report;
  - tests use small fabricated fixtures.
- **Server code rules (as in Phase A):**
  - erasable TypeScript only (no enums, no namespaces, no parameter properties);
  - `.ts` import specifiers;
  - tests run with `node --test --test-concurrency=1`.
- **App tests:** vitest with `--pool=forks --maxWorkers=2`, and `clearMocks`, `mockReset` and `restoreMocks` all `true` in the config (the user's global test rules).
- **New server dependency:** only `stripe` (approved, q433). No AWS SDK: sign S3 requests with `node:crypto`, ported from `C:\Users\heirr\Desktop\Equoria\backend\modules\news\services\s3RequestSigner.mjs`.
- **Bucket requests:** endpoint `https://t3.storageapi.dev`, virtual-host style, signed with region `"auto"`.
- **App dependencies removed:** `@supabase/supabase-js`, `@supabase/auth-helpers-react`, and the `supabase` CLI devDependency. Added: `vitest` (dev) only.
- **Messages the app relies on:**
  - Login failure must surface `Error('Invalid login credentials')` (`Login.tsx:26` compares that exact string).
  - Embed result keys stay the table name (`customers`, `jobs`, `maintenance_log`).
- **Unchanged from Phase A:** session cookie `alc_session` and the `Origin` check. Production `APP_ORIGIN` is `https://aaronslawncareapp.netlify.app`.
- **Photo links:** signed storage links last at most **300 seconds** (5 minutes). Invoice photo links are `/api/p?id=<photoId>&sig=<hex hmac>`.
- **Git:** no pushes to GitHub. Commit locally on the feature branch.

## Review Focus

1. **A search with a comma or `%`** in the customer search box (useCustomers `.or()`): it must find matching customers. It must not error, and must not match everything. The test lives in Task 6.
2. **A session expires while the app is open:** the next query returns 401, and the app must drop to the login screen, not show a blank list. The test lives in Task 7.
3. **A dump value with a tab, newline or backslash** (customer notes): it must import byte-identical. The test lives in Task 2.
4. **The phone goes offline mid-save** (`fetch` rejects): the call must come back as `{ data: null, error }` whose error is a `TypeError` with a message containing `fetch`, not a thrown exception. The test lives in Task 5.
5. **A `photos` row whose file was lost in the Supabase pause:** asking to sign it must give a clean 404 `NOT_FOUND` that the UI treats as "no image" (q432 placeholder). The bucket is never asked to sign a key the DB doesn't hold. The test lives in Task 3.

---

### Task 1: Business schema migration

**Files:**
- Create: `server/migrations/002_business.sql`
- Modify: `server/src/migrate.ts` (optional file filter), `server/test/helpers.ts` (opt-in)
- Test: `server/test/businessSchema.test.ts`

**Interfaces:**
- Produces:
  - `runMigrations(db: Db, dir: URL, filter?: (file: string) => boolean): Promise<void>`
  - `createTestDb(opts?: { business?: boolean }): Promise<Db & { close(): Promise<void> }>`. The default `business: false` skips `002_business.sql`, so existing tests that create their own `customers` and `jobs` keep passing.

- [ ] **Step 1: Write the failing test.** Use `createTestDb({ business: true })` and `loadSchema(db, QUERYABLE_TABLES)`, then assert:
  - all 16 `QUERYABLE_TABLES` exist, plus `reviews`;
  - `schema.columns.customers` has `property_location` and `stripe_customer_id`, and `information_schema` reports `property_location` as data_type `text`;
  - `schema.relations.jobs.customers` is `{kind:'one', table:'customers', localCol:'customer_id', foreignCol:'id'}`, and `schema.relations.equipment.maintenance_log.kind === 'many'`;
  - inserting a customer, then updating its name, changes `updated_at` (the trigger);
  - inserting a job with `status: 'bogus'` fails with SQLSTATE `23514`;
  - inserting two `schedule_skips` with the same `(recurring_schedule_id, skip_date)` fails with `23505`.
- [ ] **Step 2: Run** `cd server && node --test test/businessSchema.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `002_business.sql`.** Copy, in order:
  - `update_updated_at_column()`;
  - the 17 `CREATE TABLE public.*` statements (16 queryable plus `reviews`);
  - primary keys, unique constraints, foreign keys, `CHECK`s, indexes and the 4 `updated_at` triggers.

  The scratch extraction `public_ddl.sql` holds these, and the controller hands over its path. Changes from the dump:
  - `extensions.uuid_generate_v4()` becomes `gen_random_uuid()`;
  - `customers.property_location` is `text` (no PostGIS: 0 of 38 rows hold a value), and its gist index is dropped;
  - no `tiger.`, `extensions.` or `OWNER TO` references;
  - no RLS and no policies;
  - no `begin`/`commit` (Phase A ruling: migration files are one multi-statement query).
- [ ] **Step 4: Add the `filter` parameter** to `runMigrations`. It applies to the sorted file list. Make `createTestDb` pass `f => opts.business || f !== '002_business.sql'`.
- [ ] **Step 5: Run** `npm test`. Expected: all tests pass (105 existing plus the new ones).
- [ ] **Step 6: Commit** `feat(server): business schema migration from the Supabase dump`.

### Task 2: Dump importer

**Files:**
- Create: `server/src/importDump.ts`, `server/scripts/import-dump.ts`
- Test: `server/test/importDump.test.ts`, with an inline fabricated fixture string

**Interfaces:**
- Consumes: the Task 1 tables, and `createTestDb({ business: true })`.
- Produces:
  - `parseCopyBlocks(sql: string): Map<string, { columns: string[]; rows: (string | null)[][] }>`, keyed `'public.jobs'`, `'auth.users'` and so on;
  - `importDump(db: Db, sql: string, opts: { replace: boolean }): Promise<Record<string, number>>`. It returns the rows inserted per target table, including `app_users`.

- [ ] **Step 1: Write the failing tests:**
  - **escapes:** `parseCopyBlocks` decodes the COPY text escapes `\\`, `\t`, `\n`, `\r`, `\b`, `\f`, `\v` and `\N` (null). A notes value `a\tb\\nc` round-trips to `'a\tb\\nc'` with real control characters.
  - **only these blocks:** blocks other than `public.*` and `auth.users` are ignored (a `tiger.jobs` block in the fixture is skipped).
  - **import:** `importDump` loads a fixture with 2 customers, 1 job pointing at one of them, 1 recurring schedule, and 2 `auth.users` rows (one with `deleted_at` set). It then asserts:
    - returned counts `{customers: 2, jobs: 1, recurring_schedules: 1, app_users: 1}`;
    - `select password_hash from app_users` equals the fixture's `$2a$10$...` string;
    - the email is stored lowercased;
    - a `tags` value `{a,b}` reads back as `['a','b']`;
    - a jsonb `quotes.items` value reads back as an array.
  - **refusal:** a second `importDump(..., { replace: false })` rejects with message `/not empty/`.
  - **replace:** `{ replace: true }` empties the business tables and reloads them, with the same counts. It keeps an `app_users` row whose email already exists: `on conflict do nothing`.
  - **lost location:** a customer row with a non-null `property_location` makes `importDump` reject with `/property_location/`, rather than silently dropping it.
- [ ] **Step 2: Run** the test file. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Insert in foreign-key order: customers, equipment, recurring_schedules, jobs, invoices, photos, schedule_skips, maintenance_log, then the rest. Insert `app_users` from `auth.users` (id, lowercased email, `encrypted_password` as `password_hash`, created_at), skipping rows with `deleted_at`.
  - Run everything inside one `begin` … `commit`. The Db passed in must be a single connection: the script makes one `pg.Client`, and PGlite is single-connection anyway.
  - Use one parameterized `insert into public.<t> (<cols>) values ($1..$n)` per row, with every value sent as text, so Postgres's input functions parse arrays, jsonb, dates and numerics.
  - `replace` runs `truncate <business tables> cascade`.
- [ ] **Step 4: Write the script.**
  - `node scripts/import-dump.ts <dumpPath> [--replace]` reads `DATABASE_PUBLIC_URL ?? DATABASE_URL`.
  - It prints `table: count` lines and nothing from the rows themselves.
  - It exits non-zero on error, printing the error message only.
- [ ] **Step 5: Run** `npm test`. Expected: all pass.
- [ ] **Step 6: Commit** `feat(server): import the Supabase dump into the business tables`.

### Task 3: Raw-body routes, S3 client, storage routes and photo links

**Files:**
- Modify: `server/src/http/router.ts` (route options), `server/src/app.ts` (raw body), `server/src/config.ts` (optional storage settings), `server/src/index.ts` (register routes)
- Create: `server/src/storage/s3.ts`, `server/src/storage/routes.ts`
- Test: `server/test/s3.test.ts`, `server/test/storageRoutes.test.ts` (a fake S3 server built on `node:http`)

**Interfaces:**
- Produces:
  - `router.add(method, path, handler, opts?: { auth?: boolean; rawBody?: number })`. With `rawBody`, `ctx.body` is a `Buffer` of at most that many bytes (413 `TOO_LARGE` past it), and no JSON parsing happens.
  - `Config.storage: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string } | null`, from `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. It is null when any of them is missing, and the storage routes then answer 503 `STORAGE_UNCONFIGURED`.
  - `Config.photoLinkSecret: string | null` (`PHOTO_LINK_SECRET`).
  - `createS3(cfg: NonNullable<Config['storage']>, fetchImpl?: typeof fetch)`, which returns:
    - `put(key, body: Buffer, contentType): Promise<void>`
    - `remove(key): Promise<void>`
    - `presignGet(key, expiresSeconds, now?: Date): string`
  - `photoLinkSig(secret: string, photoId: string): string` (hex HMAC-SHA256), exported for Task 4.
  - Routes, all `auth: true` except `/api/p`:
    - `POST /api/storage/upload?bucket=<b>&path=<p>`: `rawBody: 6_000_000`. Replies `{ data: { path } }`.
    - `POST /api/storage/sign` with `{ bucket, path, expiresIn }`. Replies `{ data: { signedUrl } }`. `expiresIn` is capped at 300.
    - `POST /api/storage/remove` with `{ bucket, paths: string[] }`. Replies `{ data: null }`.
    - `GET /api/p?id=<photoId>&sig=<hex>`: no auth. Checks the signature with a timing-safe compare, looks up `photos.storage_path` where `deleted_at is null`, and replies 302 with `Location` set to a 300-second presigned link. A bad signature or unknown photo gets 404.

- [ ] **Step 1: Write the failing tests:**
  - **signing key:** `deriveSigningKey` matches AWS's published example (secret `wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY`, date `20120215`, region `us-east-1`, service `iam` gives `f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d`).
  - **presigned GET:** `presignGet` on a fixed `now` produces a URL on host `<bucket>.t3.storageapi.dev`, with `X-Amz-Expires=300`, a credential scope containing `/auto/s3/aws4_request`, and `X-Amz-SignedHeaders=host`.
  - **upload:** `put` sends `PUT /<key>` with `x-amz-content-sha256` equal to the body's sha256.
  - **object keys:** the stored key is `<bucket>/<path>` (`job-photos/abc/1-before.jpg`).
  - **path validation:** bucket not in `{job-photos, receipts}` gives 400 `BAD_BUCKET`. A path not matching `^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$`, or containing `..`, gives 400 `BAD_PATH`.
  - **size limit:** an upload past 6,000,000 bytes gives 413.
  - **sign:** `sign` for a path with no matching `photos.storage_path` or `expenses.receipt_path` row gives 404 `NOT_FOUND`, and the fake S3 server sees no request. That is Review Focus 5.
  - **photo link:** `/api/p` with a valid signature gives 302, a tampered `sig` gives 404, and a soft-deleted photo gives 404.
  - **auth and config:** unauthenticated upload, sign or remove give 401. Without S3 config they give 503 `STORAGE_UNCONFIGURED`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Port the Equoria signer's canonical-request and signing-key code into `s3.ts`, adding query-string presigning (`UNSIGNED-PAYLOAD`) and DELETE.
  - Add the `rawBody` route option.
  - Add the storage settings to config.
  - Write the routes and register them in `index.ts`.
- [ ] **Step 4: Run** `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(server): bucket storage routes and signed photo links`.

### Task 4: Stripe routes (port of the three edge functions)

**Files:**
- Create: `server/src/stripe/routes.ts`
- Modify: `server/package.json` (add `stripe`), `server/src/config.ts` (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, optional, so `Config.stripe: { secretKey; webhookSecret } | null`), `server/src/index.ts`
- Test: `server/test/stripeRoutes.test.ts`
- Read for porting: `supabase/functions/create-payment-intent/index.ts`, `supabase/functions/send-invoice-sms/index.ts`, `supabase/functions/stripe-webhook/index.ts`

**Interfaces:**
- Consumes: `photoLinkSig` and `Config.photoLinkSecret` (Task 3), and the `rawBody` route option (Task 3).
- Produces:
  - `registerStripeRoutes(r, deps: { db: Db; config: Config; stripe: StripeLike; publicOrigin: string })`. `StripeLike` is the narrow interface of Stripe methods used, so tests inject a fake.
  - `POST /api/stripe/create-payment-intent` (auth): same body and response as the edge function (`{ clientSecret }`, or `{ error }`).
  - `POST /api/stripe/send-invoice` (auth): same body union and response as `send-invoice-sms`, including `alreadyPaid`. Errors are non-2xx `{ error: string }`. The invoice's photo link is `${publicOrigin}/api/p?id=<photoId>&sig=<photoLinkSig>`, which replaces the 90-day signed URL.
  - `POST /api/stripe/webhook`: no auth, `rawBody: 1_000_000`, exempt from the Origin check, because Stripe sends no Origin.
    - It verifies `Stripe-Signature` with `stripe.webhooks.constructEvent`.
    - It handles the same 5 event types the edge function handles, with the same invoice updates.
    - A bad signature gets 400.
- [ ] **Step 1: Write the failing tests** with a fake `StripeLike` and PGlite (`business: true`):
  - **payment intent:** create-payment-intent on an unpaid invoice returns the fake's `client_secret` and stores `stripe_payment_intent_id`. On a paid invoice it returns 400 with `{ error }`.
  - **send-invoice:** with `{ invoiceId, jobData }`, it inserts an `invoices` row, sets `stripe_invoice_id` and `stripe_invoice_url`, and returns `{ success: true, hosted_invoice_url }`.
  - **photo link:** with `photoPath`, the invoice item description contains `/api/p?id=` and no bucket hostname.
  - **webhook:** an unsigned POST gets 400. A valid `payment_intent.succeeded` event (signed with the test secret using `stripe.webhooks.generateTestHeaderString`) marks the invoice `paid` with `paid_at` set.
  - **Origin check:** the webhook route accepts a POST with no Origin header, and every other POST still requires it.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Port the logic faithfully, with the same statuses, fields and messages.
  - Exempt the route from the Origin check through a route option `{ skipOrigin: true }`. That means matching the route before the Origin check in `app.ts`.
  - Construct with `new Stripe(secretKey, { apiVersion: '2023-10-16' })`.
  - Routes answer 503 `STRIPE_UNCONFIGURED` when `Config.stripe` is null.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(server): Stripe payment, invoice and webhook routes`.

### Task 5: App query client `src/lib/api.ts`

**Files:**
- Create: `src/lib/api.ts`, `src/lib/api.test.ts`, `vitest.config.ts`
- Modify: `package.json` (add `vitest`; `"test": "vitest run --pool=forks --maxWorkers=2"`)

**Interfaces:**
- Produces:
  - `class ApiError extends Error { code: string; status: number; context?: Response }`
  - `api.from(table: string)`, which returns a `QueryBuilder` implementing `PromiseLike<{ data: any; error: Error | null; count?: number | null }>`, with methods that each return `this`:
    - `select(columns = '*', opts?: { count?: 'exact'; head?: boolean })`
    - `insert(values: object | object[])`, `update(values: object)`, `delete()`
    - `eq`, `neq`, `gte`, `lte`, `like` taking `(col, value)`
    - `in(col, values[])`, `is(col, null)`, `not(col, 'is', null)`
    - `or(filters: OrFilter[])`, where `OrFilter = { col: string; op: 'eq' | 'ilike'; value: string }`
    - `order(col, opts?: { ascending?: boolean })`, `limit(n)`, `single()`
    - `select(str?)` after `insert` or `update` sets `returning = str ?? '*'`
  - `onUnauthenticated(cb: () => void): () => void`. Listeners fire on any 401 from `/api/*` except `/api/auth/login`.
  - `apiFetch(path: string, init?: RequestInit): Promise<Response>`, the shared fetch with `credentials: 'same-origin'` and a JSON content type when the body is a string.
  - **Wire format:** POST `/api/query` with the Phase A `QueryRequest`:
    - `filters` in call order;
    - `not(col, 'is', null)` becomes `{ not: { col, op: 'is', value: null } }`;
    - `or([...])` becomes `{ or: [...] }`;
    - `delete()` becomes `action: 'delete'`;
    - `single()` becomes `single: 'one'`;
    - `count: 'exact'` with `head: true` reads `{ count }`.

- [ ] **Step 1: Write the failing tests**, with `fetch` mocked via `vi.stubGlobal`:
  - **chain order doesn't matter:** `api.from('jobs').select('*, customers(name)').is('deleted_at', null).order('scheduled_date', { ascending: true }).eq('status', 'scheduled')` posts exactly:

    ```
    {table:'jobs', action:'select', select:'*, customers(name)',
     filters:[{col:'deleted_at',op:'is',value:null},{col:'status',op:'eq',value:'scheduled'}],
     order:[{col:'scheduled_date',ascending:true}]}
    ```
  - **default order is ascending:** `.order('name')` sends `ascending: true`.
  - **returning:** `insert({a:1}).select().single()` sends `action:'insert', values:{a:1}, returning:'*', single:'one'` and resolves `{ data: row, error: null }`.
  - **chained updates:** `update({x:1}).eq('id','1')` and `Promise.all([b1, b2])` each post once, when awaited.
  - **count:** `select('*', { count: 'exact', head: true })` resolves `{ data: null, count: 7, error: null }` from server `{data:null,count:7}`.
  - **server errors:** server 400 `{error:{code:'23505',message:'dup'}}` resolves `{ data: null, error }`, where `error instanceof ApiError`, `error.message === 'dup'` and `error.code === '23505'`.
  - **network failure:** `fetch` rejecting with `new TypeError('Failed to fetch')` resolves `{ data: null, error }`, where `error instanceof TypeError` and `error.message` includes `'fetch'`. That is Review Focus 4.
  - **401 listener:** a 401 from `/api/query` calls a registered `onUnauthenticated` listener once.
  - **awaiting twice:** awaiting the same builder twice posts twice. No caching.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `api.ts`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(app): api.ts query client for the Railway server`.

### Task 6: Storage and functions client, and swapping every call site

**Files:**
- Modify: `src/lib/api.ts` (add `storage` and `functions`), every file that imports `@/lib/supabase` (except `AuthProvider.tsx`, which is Task 7), `src/hooks/useCustomers.ts:20`, `.env.example`
- Delete: `src/lib/supabase.ts`, but only in Task 7, once AuthProvider no longer imports it
- Test: `src/lib/api.test.ts` (extend), `src/hooks/customerSearch.test.ts`

**Interfaces:**
- Consumes: the Task 5 `api`, `ApiError` and `apiFetch`; the Task 3 storage routes; the Task 4 Stripe routes.
- Produces:
  - `api.storage.from(bucket)`, with:
    - `upload(path, file: Blob, opts?)`, which gives `{ data: { path } | null, error }`. It POSTs the raw body to `/api/storage/upload?bucket=&path=` with `Content-Type: file.type`.
    - `remove(paths)`, which gives `{ data, error }`.
    - `createSignedUrl(path, expiresIn)`, which gives `{ data: { signedUrl } | null, error }`.
  - `api.functions.invoke(name, { body })`, which gives `{ data, error }`:
    - `'create-payment-intent'` goes to `/api/stripe/create-payment-intent`.
    - `'send-invoice-sms'` goes to `/api/stripe/send-invoice`.
    - Non-2xx gives `error = ApiError` with `context` set to the raw `Response`, so the parsing at `useInvoices.ts:183-205` keeps working unchanged.
  - `customerSearchFilters(search: string): OrFilter[]` in `src/hooks/useCustomers.ts`. It returns ilike filters on `name`, `phone` and `property_address`, with value `%<escaped>%`, where `\`, `%` and `_` in the search are backslash-escaped.

- [ ] **Step 1: Write the failing tests:**
  - **search escaping:** `customerSearchFilters('50% off, a_b')` gives 3 filters, each with value `'%50\\% off, a\\_b%'`. The comma stays inside one value. That is Review Focus 1.
  - **upload:** `storage.from('job-photos').upload('j1/1-before.jpg', blob)` POSTs to `/api/storage/upload?bucket=job-photos&path=j1%2F1-before.jpg`.
  - **functions:** `functions.invoke('send-invoice-sms', { body })` that gets a 400 resolves `{ data: null, error }`, and `await error.context.text()` returns the server body.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement**, then mechanically swap the call sites:
  - `import { supabase } from '@/lib/supabase'` becomes `import { api } from '@/lib/api'`, and `supabase.` becomes `api.`, in the 17 files the catalog lists;
  - replace the `.or()` string with `.or(customerSearchFilters(search))`;
  - remove `VITE_SUPABASE_*` from `.env.example`.

  Leave the hooks' logic unchanged: the catalog shows every method they use is covered.
- [ ] **Step 4: Verify:**
  - `npm test` passes;
  - `npx tsc --noEmit -p tsconfig.json` reports no errors;
  - `grep -rn "lib/supabase\|supabase\." src --include=*.ts --include=*.tsx --include=*.jsx` lists only `AuthProvider.tsx` and `src/lib/supabase.ts`.
- [ ] **Step 5: Commit** `feat(app): move data, storage and payment calls to the Railway API`.

### Task 7: Auth client and AuthProvider

**Files:**
- Create: `src/lib/auth.ts`, `src/lib/auth.test.ts`
- Modify: `src/components/providers/AuthProvider.tsx`, `package.json` (remove the 3 supabase packages)
- Delete: `src/lib/supabase.ts`

**Interfaces:**
- Consumes: `apiFetch` and `onUnauthenticated` (Task 5).
- Produces:
  - `type AppUser = { id: string; email: string }`
  - `getSession(): Promise<AppUser | null>`: GET `/api/auth/session`. A 401 gives null.
  - `signIn(email, password): Promise<{ error: Error | null }>`:
    - 401 gives `Error('Invalid login credentials')`;
    - 429 gives `Error('Too many failed attempts. Try again in 15 minutes.')`;
    - a network failure gives that error as is.
  - `signOut(): Promise<void>`: POST `/api/auth/logout`, then notify listeners.
  - `onAuthStateChange(cb: (user: AppUser | null) => void): () => void`
  - The `AuthProvider` context keeps its current shape (`user`, `loading`, `signIn`, `signOut`, and `session` if consumers read it; check the consumers listed in the catalog), with `User` replaced by `AppUser`.
- [ ] **Step 1: Write the failing tests:**
  - **login mapping:** `signIn` maps 401 to the exact message `'Invalid login credentials'`, and on 200 notifies listeners with the user.
  - **expired session:** after `onAuthStateChange(cb)`, a 401 from a `/api/query` call made through `api` calls `cb(null)`. That is Review Focus 2.
  - **sign out:** `signOut` calls `cb(null)`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement**, rewrite AuthProvider, delete `src/lib/supabase.ts`, and run `npm uninstall @supabase/supabase-js @supabase/auth-helpers-react supabase`.
- [ ] **Step 4: Verify:**
  - `npm test` passes;
  - `npx tsc --noEmit` reports no errors;
  - `npm run build` succeeds;
  - `grep -rn "@supabase" src package.json` finds nothing.
- [ ] **Step 5: Commit** `feat(app): cookie-session auth against the Railway server`.

### Task 8: Netlify proxy, dev proxy and service worker

**Files:**
- Modify: `netlify.toml`, `vite.config.ts`
- Test: `src/lib/config.test.ts`, which reads the two files as text

**Interfaces:**
- Produces:
  - Netlify rule `from = "/api/*"`, `to = "https://api-production-4511959c.up.railway.app/api/:splat"`, `status = 200`, `force = true`, placed before the `/*` SPA fallback.
  - Vite `server.proxy['/api']`:
    - target `process.env.VITE_API_TARGET ?? 'http://localhost:3000'`;
    - when `VITE_API_ORIGIN` is set, every proxied request's `origin` header is overwritten with it, so a local dev build can test against Railway.
  - The workbox supabase runtime-caching rule is removed, and `navigateFallbackDenylist: [/^\/api\//]` is added.
- [ ] **Step 1: Write the failing test:**
  - in `netlify.toml`, the `/api/*` redirect comes before `/*`, and its status is 200;
  - `vite.config.ts` contains no `supabase.co`, and does contain `navigateFallbackDenylist`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(app): proxy /api to Railway through Netlify`.

### Task 9: Deploy, import and go live (the controller runs this, not a subagent)

Operations with outside effects. Run them in order and record each result in the ledger and the handoff doc's "Deployed" section.

- [ ] **Bucket:** create a Railway bucket `aarons-files` in project `aarons-lawn-care`. Set `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` on `api` from its credentials, plus a random 32-byte hex `PHOTO_LINK_SECRET`.
- [ ] **Stripe variables:** set `STRIPE_SECRET_KEY` on `api`, in the same mode as the production app's `VITE_STRIPE_PUBLISHABLE_KEY`. Check that key's prefix with `netlify env:get` without printing the value. If production is live mode and only test keys exist locally, leave Stripe unset and post a question for the owner.
- [ ] **Proxy signature:** set the same random `NETLIFY_PROXY_SECRET` (32 characters or more) on `api` and on the app's Netlify site (Runtime scope), then redeploy the site. See `server/README.md`.
- [ ] **Deploy the server:** from `app/`, run `railway up server --path-as-root --service api`. Expect:
  - the health check is green;
  - the logs show `tables:` listing all 16;
  - an anonymous POST `/api/storage/sign` gives 401.
- [ ] **Import:**
  1. Create a temporary TCP proxy on Postgres.
  2. Run `DATABASE_PUBLIC_URL=… node scripts/import-dump.ts ../../aaronslawncarebackup/aaronslawncarebackup.backup`.
  3. Expect these counts: customers 38, jobs 339, invoices 42, recurring_schedules 22, customer_services 26, schedule_skips 2, quotes 2, follow_up_reminders 1, photos 1, app_users 2.
  4. **Delete the TCP proxy** immediately afterwards.
- [ ] **Webhook:** register the Stripe webhook endpoint `https://aaronslawncareapp.netlify.app/api/stripe/webhook` for the 5 handled events through the Stripe API. Set the returned `STRIPE_WEBHOOK_SECRET` on `api`, then redeploy. Record the endpoint id.
- [ ] **Smoke test:**
  1. Run the dev build with `VITE_API_TARGET=https://api-production-4511959c.up.railway.app VITE_API_ORIGIN=https://aaronslawncareapp.netlify.app`.
  2. Log in with a temporary test account: create it with `set-password`, and delete it after.
  3. Check that the customer list shows 38 customers, a job page opens, the invoice list loads and the reports load.
  4. Check that the photo with a lost file shows the placeholder.
- [ ] **Raise the cap:** `railway usage limit set --workspace 1b63c88e-f231-443e-a4b2-e34bbe1850df --target workspace --hard 20 --json`, then read it back. Leave the $5 soft alert unchanged.
- [ ] **Go live:**
  1. Run `netlify deploy --prod` for site `aaronslawncareapp` from a clean build.
  2. Verify that production login works through `/api`.
  3. Verify that a login attempt is recorded with the real client IP, not a Netlify one.
- [ ] **Archive Supabase:** `git mv supabase archive/supabase-2026-11`. Commit that and the handoff doc update.

## Out of scope (later plans)

- Moving the public website and the quote generator to Railway (q19). This also covers the Netlify Forms replacement and the Reviews page, and waits for q28 (email sender).
- The phone assistant, Stacey's Desk and Office, push notifications, and the mailer campaign section (q27 and q28 pending).
- Matching payments made during the Supabase pause against Stripe: a separate check with the owner after go-live.
