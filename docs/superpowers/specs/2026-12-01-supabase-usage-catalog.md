# supabase-js usage catalog (app/src)

Root: C:\Users\heirr\Desktop\Hope2_Studio\Aarons_Lawn_Care\app. Paths below are relative to `src/` unless noted.
Importers of `@/lib/supabase`: 18 files (14 hooks incl. useOfflineMutation, lib/offlineSync.ts, components/payments/PaymentForm.tsx, components/providers/AuthProvider.tsx, pages/CustomerDetail.tsx, pages/ExpenseForm.tsx, pages/Quotes.jsx). Type-only imports: `User, Session` from `@supabase/supabase-js` (AuthProvider.tsx:2); `Database` from `@/types/supabase` (src/types/supabase.ts; Row/Insert/Update types in hooks and the generic arg to createClient).
Total supabase call sites: ~90 = 78 `.from(table)` chains (76 literal + 2 dynamic `from(table)`), 6 storage, 4 auth, 2 functions.invoke. No rpc, no realtime, no upsert.
Counts below are by `.method(` line hits in files importing the client; approximate by +/-1 (Dexie `.update/.delete` in offlineSync.ts:13,20,22 are not supabase).

## 1. Query builder methods
Every chain starts `supabase.from('<table>')`. Results are destructured `{ data, error }` (or `{ count }`), then `if (error) throw error`.

| method | uses | examples | notes |
|---|---|---|---|
| select (read) | ~38 | hooks/useCustomers.ts:15; hooks/useJobs.ts:38; hooks/usePhotos.ts:23 | `*`, column lists, embeds (section 2) |
| select (after mutation) | ~18 | hooks/useCustomers.ts:55,75; hooks/useJobs.ts:85,105; hooks/useCustomerServices.ts:29 | `.insert(x).select().single()` and `.update(x).eq().select().single()`; Quotes.jsx:547 uses `.select("id")`; useInvoices.ts:109, useJobs.ts:85,105, useReminders.ts:53 pass embed strings |
| insert | ~19 | hooks/useCustomers.ts:54; hooks/useRecurringSchedules.ts:244; pages/Quotes.jsx:547 | single object everywhere EXCEPT bulk array: useRecurringSchedules.ts:244 `insert(newJobs)` (no select, result ignored); offlineSync.ts:41 insert(payload) without select |
| update | ~24 | hooks/useJobs.ts:124; hooks/useInvoices.ts:144; pages/Quotes.jsx:544 | always followed by `.eq(...)`; multi-filter updates in useRecurringSchedules.ts:102-106 and :125-129 (3 filters incl. gte) |
| delete | 4 | hooks/useCustomerComms.ts:55; hooks/useCustomerServices.ts:43; hooks/useExpenses.ts:75; hooks/useRecurringSchedules.ts:134 | hard deletes by `.eq('id', x)`; other deletes are soft (update deleted_at) |
| upsert | 0 | | not used. No onConflict / ignoreDuplicates |
| eq | ~58 | hooks/useCustomers.ts:38; hooks/useJobs.ts:68; hooks/useReminders.ts:27 | string ids/values and booleans (is_completed false/true useReminders.ts:27,35; is_active true useSeasonalMessages.ts:70, useRecurringSchedules.ts:278) |
| neq | 1 | hooks/useRecurringSchedules.ts:238 `.neq('status','cancelled')` | |
| gt / lt | 0 | | |
| gte | 5 | hooks/useExpenses.ts:37; hooks/useReminders.ts:36; hooks/useRecurringSchedules.ts:129; hooks/useReports.ts:27,35 | date strings; useReminders.ts:36 compares timestamptz with `today + 'T00:00:00'` |
| lte | 3 | hooks/useExpenses.ts:37; hooks/useReports.ts:28,36 | useExpenses.ts:36 uses `${month}-31` as end date (invalid for short months) |
| like | 1 | hooks/useInvoices.ts:65 `.like('invoice_number', `${prefix}%`)` | prefix match |
| ilike | 0 as method | | only inside the `.or()` string |
| in | 2 | hooks/usePhotos.ts:221 `.in('job_id', jobIds)`; hooks/useRecurringSchedules.ts:237 `.in('scheduled_date', dates)` | arrays of strings |
| is | 13 | hooks/useCustomers.ts:16; hooks/useInvoices.ts:27; hooks/usePhotos.ts:223 | ALL `.is('<col>', null)`; 12x `deleted_at`, plus usePhotos.ts:223 `.is('customer_id', null)` |
| not | 1 | hooks/useSeasonalMessages.ts:71 `.not('email', 'is', null)` | |
| or | 1 | hooks/useCustomers.ts:20 | verbatim below |
| contains / range / maybeSingle | 0 | | |
| order | ~18 | hooks/useCustomers.ts:17; hooks/useJobs.ts:40-41; hooks/useCustomerComms.ts:16 | `{ ascending: true|false }` or bare column (`.order('name')` useCustomers.ts:17). Two chained orders: useJobs.ts:40 then :41. NO foreignTable / nullsFirst options |
| limit | 2 | hooks/useInvoices.ts:67; hooks/useRecurringSchedules.ts:153 | `.limit(1)`; result read as array (data[0]) |
| single | 29 | hooks/useCustomers.ts:39; hooks/useJobs.ts:69; pages/Quotes.jsx:547 | errors on 0 or >1 rows; never inspected for PGRST116 |
| count / head | 1 | hooks/useReports.ts:41 `.select('*', { count: 'exact', head: true })` | reads `{ count }` only, no data; only count usage in the app |

Verbatim `.or()` (only one):
- hooks/useCustomers.ts:20: query.or(`name.ilike.%${search}%,phone.ilike.%${search}%,property_address.ilike.%${search}%`)   (applied after `.is('deleted_at', null).order('name')`; search is NOT escaped)

Builder patterns the replacement must support:
- Conditional chaining: `let query = supabase.from(..).select(..)...; if (x) query = query.eq(..); const {data,error} = await query` (useCustomers.ts:13-23, useExpenses.ts:27-40, useInvoices.ts:24-33, useJobs.ts:36-52). Builder must be thenable and reassignable; filters are added AFTER `.order()` (useJobs.ts:42-51), so call order must not matter.
- `Promise.all(array of update builders)` (useJobs.ts:~178-189 rain-day): builders must be awaitable thenables.
- Dynamic table: `(supabase as any).from(table)` then `from.insert(payload)`, `.update(rest).eq('id', id)` (useOfflineMutation.ts:25, offlineSync.ts:37).

## 2. Select strings (verbatim)
- `'*'`: useCustomerComms.ts:14; useCustomerServices.ts:15; useCustomers.ts:15,37; useEquipment.ts:44; useExpenses.ts:29; usePhotos.ts:23; useRecurringSchedules.ts:76,277; useSeasonalMessages.ts:23,61; CustomerDetail.tsx:354
- `.select()` no arg (after insert/update, returns all cols): useCustomers.ts:55,75; useCustomerServices.ts:29; useEquipment.ts:73,85,97; useExpenses.ts:51,63; useSeasonalMessages.ts:35,47; useRecurringSchedules.ts:41; usePhotos.ts:73,119; useCustomerComms.ts:37
- `'*, maintenance_log(*)'`: useEquipment.ts:59 (one-to-many embed)
- `'*, customers(name, email, phone)'`: useInvoices.ts:26, 109
- `'*, customers(name, email, phone, property_address)'`: useInvoices.ts:47
- `'total'`: useInvoices.ts:136
- `'invoice_number'`: useInvoices.ts:64
- `'*, customers(name, property_address, property_city, property_state, property_zip, phone, email)'`: useJobs.ts:38, 85, 105
- `'*, customers(name, property_address, phone)'`: useJobs.ts:67
- `'scheduled_date, original_date'`: useJobs.ts:142
- `'id, scheduled_date, original_date'`: useJobs.ts:171
- `'id'`: usePhotos.ts:209; useRecurringSchedules.ts:151
- `'*, jobs(service_type, scheduled_date)'`: usePhotos.ts:200, 220 (many-to-one embed)
- `'*, customers(name, property_address)'`: useRecurringSchedules.ts:25
- `'skip_date'`: useRecurringSchedules.ts:173
- `'scheduled_date'`: useRecurringSchedules.ts:235
- `'*, customers(name, phone)'`: useReminders.ts:26, 34, 53
- `'total, payment_status, invoice_date'`: useReports.ts:25
- `'status, service_type, scheduled_date'`: useReports.ts:33
- `'*', { count: 'exact', head: true }`: useReports.ts:41
- `'email, name'`: useSeasonalMessages.ts:69
- `'id, name, property_address, property_city, property_state, property_zip, phone, email'`: Quotes.jsx:340
- `"id"` (after insert): Quotes.jsx:547
Embeds: all single-level, no aliases (no `customer:customers(...)`), no `!inner`, no `!fk` hints, no nesting, no filters on embedded tables. The result key is the TABLE name (`customers`, `jobs`, `maintenance_log`) and code depends on it (InvoiceWithCustomer.customers, JobWithCustomer.customers, photo.jobs, equipment.maintenance_log). customers/jobs embeds are to-one and nullable; maintenance_log is an array. Embeds are also used on insert/update `.select(embed).single()` return values (useInvoices.ts:109, useJobs.ts:85,105, useReminders.ts:53).

## 3. Tables touched
- customers: read useCustomers.ts:14,36; useReports.ts:40 (count); useSeasonalMessages.ts:68; Quotes.jsx:339. insert useCustomers.ts:53. update (incl. soft delete) useCustomers.ts:72,94.
- customer_communications: read useCustomerComms.ts:13; insert :30; delete :54.
- customer_services: read useCustomerServices.ts:14; insert :29; delete :43.
- jobs: read useJobs.ts:37,66,141,170; usePhotos.ts:208; useRecurringSchedules.ts:150,234; useReports.ts:32. insert useJobs.ts:83; useRecurringSchedules.ts:156,244. update useJobs.ts:102,123,148,181; useRecurringSchedules.ts:102,125.
- invoices: read useInvoices.ts:25,46,63,135; useReports.ts:24. insert useInvoices.ts:107. update useInvoices.ts:143,220 (soft delete).
- photos: read usePhotos.ts:22,199,219. insert :65,111. update :137,157,178 (notes, soft delete).
- recurring_schedules: read useRecurringSchedules.ts:24,75,276. insert :39. update :67,250. delete :133.
- schedule_skips: insert useRecurringSchedules.ts:96; read :172.
- equipment: read useEquipment.ts:43,58; insert :73; update :85.
- maintenance_log: insert useEquipment.ts:97 (read only via embed).
- expenses: read useExpenses.ts:28; insert :51; update :63; delete :75.
- follow_up_reminders: read useReminders.ts:25,33; insert :51; update :70.
- seasonal_messages: read useSeasonalMessages.ts:22,60; insert :35; update :47.
- quotes: read CustomerDetail.tsx:353; insert Quotes.jsx:547; update Quotes.jsx:544.
- Dynamic (any table): insert/update/soft-delete via offline queue (section 9). useOfflineAwareMutation (hooks/useOfflineMutation.ts) has NO importers (dead code), so the queue is never fed; replay in lib/offlineSync.ts is live (AppLayout.tsx:38) but always sees an empty queue.

## 4. rpc
None. No `supabase.rpc` in src.

## 5. Auth (components/providers/AuthProvider.tsx unless noted)
- `supabase.auth.getSession()` :22 -> `{ data: { session } }`; sets session, `session?.user ?? null`, loading=false on mount.
- `supabase.auth.onAuthStateChange((_event, session) => ...)` :29 -> `{ data: { subscription } }`; cleanup `subscription.unsubscribe()` :37. Event name unused.
- `supabase.auth.signInWithPassword({ email, password })` :41 -> reads `{ error }`; returns `{ error: error as Error | null }`. pages/Login.tsx:26-28 compares `error.message === 'Invalid login credentials'` (exact string) to show "Incorrect email or password."; otherwise shows error.message.
- `supabase.auth.signOut()` :46.
Consumers via useAuth: ProtectedRoute.tsx:5 (user, loading), AppLayout.tsx:17 (user, signOut), Dashboard.tsx:18 (user), Login.tsx:6 (user, signIn, loading). No access_token read in src; no signUp, resetPassword, updateUser, OAuth, getUser, refreshSession. Default createClient options: session persisted in localStorage + auto-refresh; replacement must provide persistence and the onAuthStateChange subscription contract. Supabase also auto-attaches the user JWT to all REST/storage/functions calls.

## 6. Storage
| bucket | method | path shape | file:line |
|---|---|---|---|
| job-photos | upload(path, File, { cacheControl: '3600', upsert: false }) | `${jobId}/${Date.now()}-${photoType}.${ext}` | hooks/usePhotos.ts:56-60 |
| job-photos | upload(path, File, { cacheControl: '3600', upsert: false }) | `customers/${customerId}/${Date.now()}-${photoType}.${ext}` | hooks/usePhotos.ts:103-107 |
| job-photos | remove([storagePath]) (error ignored) | photos.storage_path | hooks/usePhotos.ts:155 and :175 |
| job-photos | createSignedUrl(storagePath, 3600) -> data.signedUrl | 1 hour expiry | hooks/usePhotos.ts:245-246 (getPhotoUrl; used by components/photos/JobPhotos.tsx:24, pages/CustomerDetail.tsx:456) |
| receipts | upload(path, File) (no options) | `receipts/${Date.now()}.${ext}` | pages/ExpenseForm.tsx:65 |
Uploaded body is a `File` from lib/compressImage.ts. No getPublicUrl, list, download, move. The `receipts` path is uploaded and returned (ExpenseForm.tsx:66) but nothing reads a receipt back (no signed URL for receipts).

## 7. Functions (`supabase.functions.invoke`)
- `'create-payment-intent'` components/payments/PaymentForm.tsx:27; body `{ invoiceId: invoice.id, paymentMethodType: paymentMethod }`; reads `data.clientSecret`; handles `fnError` (throw) and `data?.error` (throw new Error(data.error)) at :31-32.
- `'send-invoice-sms'` hooks/useInvoices.ts:180; body = CreateStripeInvoiceInput, a union: `{ invoiceId, jobData: { customer_id, job_id?, service_type, amount, notes?, due_days? }, photoPath? }` OR `{ existingInvoiceId }`; returns `{ success, invoiceId, stripe_invoice_id, hosted_invoice_url }`. Unusual error handling (useInvoices.ts:183-205): reads `error.context` (raw fetch Response), calls `ctx.text()`, JSON.parses `{ error: string }` and throws new Error(that); also `if (data?.error && !data?.alreadyPaid) throw new Error(data.error)` :205 (non-2xx vs 2xx-with-error and an `alreadyPaid` flag are both meaningful).
Edge function folders in supabase/functions: create-payment-intent, send-invoice-sms, stripe-webhook. stripe-webhook is NOT invoked by the client (Stripe -> server).

## 8. Realtime / channels
None. No `.channel(`, `postgres_changes`, `.subscribe(`, `removeChannel` in src (only auth.onAuthStateChange).

## 9. Offline queue
- lib/offlineDb.ts: Dexie db `AaronsLawnCare`, v1 store `offlineQueue: '++id, action, table, timestamp'`. Record `OfflineAction { id?: number; action: string; table: string; payload: Record<string, unknown>; timestamp: number; retries: number }`. `queueOfflineAction(action: 'insert'|'update'|'delete', table, payload)` :26-38; `getPendingCount()` :40 (AppLayout).
- hooks/useOfflineMutation.ts `useOfflineAwareMutation(table, action, invalidateKeys)`: if `!navigator.onLine` queue and return `{queued:true}` (:19-22). Online: `(supabase as any).from(table)`; insert -> `.insert(payload).select().single()`; update -> `{id,...rest}` -> `.update(rest).eq('id', id).select().single()`; delete -> SOFT delete `.update({ deleted_at: now }).eq('id', id)` (:25-51). Catches network failure via `err instanceof TypeError && err.message.includes('fetch')` (:55) then queues. api.ts must throw a TypeError whose message contains "fetch" on network failure (browser fetch gives "Failed to fetch") or this check must be updated. NO importers (dead).
- lib/offlineSync.ts `syncOfflineQueue()` :5: iterates queue ordered by timestamp; per item calls processAction; success -> delete row; failure -> retries+1; dropped when `item.retries >= 4`. Called from components/layout/AppLayout.tsx:38 when connectivity returns. processAction :31-61: `supabase.from(table)`; insert -> `from.insert(payload)` (no select); update -> `{id,...rest}` -> `from.update(rest).eq('id', id)`; delete -> `from.update({ deleted_at: now }).eq('id', id)`; else throws. Each checks `{ error }` and throws.
- No other mutation is offline-aware.
- vite.config.ts:36-47 (vite-plugin-pwa/workbox generateSW; no custom SW file): runtimeCaching `{ urlPattern: /^https:\/\/.*\.supabase\.co\/.*/i, handler: 'NetworkFirst', options: { cacheName: 'supabase-api', expiration: { maxEntries: 50, maxAgeSeconds: 300 } } }`. Only matches https *.supabase.co, so after the switch to the Node server it stops caching API GETs unless the pattern is changed. `globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}']`. No `sw.js` in public and no serviceWorker refs in src.

## 10. Error handling assumptions
Convention: `const { data, error } = await ...; if (error) throw error` (raw error object thrown).
- NO code reads `error.code` (no PGRST116, 23505 etc.) anywhere in src.
- `error.message` reads:
  - pages/Login.tsx:26-28 exact `'Invalid login credentials'` (LOAD-BEARING string for auth failure).
  - react-query error display: pages/Customers.tsx:50, Equipment.tsx:27, Expenses.tsx:68, Invoices.tsx:74, Jobs.tsx:96.
  - `err instanceof Error ? err.message : fallback`: components/payments/MarkPaidModal.tsx:36, PaymentMethodModal.tsx:118,167,189, PaymentForm.tsx:34, pages/InvoiceDetail.tsx:54, components/photos/JobPhotos.tsx:52. Supabase PostgrestError is a plain object (not instanceof Error), so for plain query failures those currently show the fallback; throwing real Error instances from api.ts will change that.
  - pages/JobForm.tsx:168 `err?.message`.
  - useInvoices.ts:183-205 error.context Response parsing (section 7).
  - useOfflineMutation.ts:55 TypeError/'fetch' (section 9).
- Call sites that never check error: useRecurringSchedules.ts:124-129, :156, :244, :249-252; usePhotos.ts:155,175 (storage remove); useReports.ts:23,31 (`{data}` only); CustomerDetail.tsx:352; Quotes.jsx:544,547.
- `.single()` zero rows: useJobs.ts:69,144; useCustomers.ts:39; useRecurringSchedules.ts:78 (`if (schedule)`). None branch on PGRST116.
- Return-shape reliance: insert/update `.select().single()` returns the full row (code uses data.id, data.customer_id, data.equipment_id); with an embed select string the row must include the embed.
- Values: `date` columns 'YYYY-MM-DD' strings; timestamps ISO strings; numerics may be number or string (`Number(i.total)` in useReports).

## 11. Env vars
- `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`: read only in lib/supabase.ts:4-5 (console.error if missing :8). Defined in app/.env (live values present) and .env.example:2-3. vite.config.ts reads no env vars.
- Adjacent, not supabase: VITE_STRIPE_PUBLISHABLE_KEY (lib/stripe.ts:3), VITE_GOOGLE_MAPS_API_KEY (lib/routeOptimizer.ts:22, plain fetch).
- package.json deps: `@supabase/supabase-js ^2.99.1`, `@supabase/auth-helpers-react ^0.15.0` (NOT imported anywhere in src), devDep `supabase ^2.78.1` (CLI).

## 12. Tests
- No test files in `src/`; no `__mocks__`; no vitest/jest config or test script found. Nothing in src mocks supabase.
- Only tests in repo: `server/test/*.test.ts` (out of scope: auth, compile, db, deploy, http, migrate, parseSelect, passwordInput, passwords, queryRoute, schema, setPassword). `_bmad/tea/testarch/knowledge/playwright-config.md` is documentation only.
