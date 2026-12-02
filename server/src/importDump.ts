import type { Db } from './db.ts';

export type ImportResult = {
  counts: Record<string, number>;
  users: { imported: string[]; skipped: { email: string | null; reason: string }[] };
};

export type CopyBlock = { columns: string[]; rows: (string | null)[][] };

// Foreign-key order: parents before children. The 17 tables of 002_business.sql.
export const BUSINESS_TABLES = [
  'customers',
  'equipment',
  'recurring_schedules',
  'jobs',
  'invoices',
  'photos',
  'schedule_skips',
  'maintenance_log',
  'contracts',
  'customer_communications',
  'customer_services',
  'expenses',
  'follow_up_reminders',
  'offline_queue',
  'quotes',
  'reviews',
  'seasonal_messages',
] as const;

const COPY_HEADER = /^COPY ([A-Za-z_][\w]*\.[A-Za-z_][\w]*) \(([^)]*)\) FROM stdin;$/;
const COPY_END = '\\.';
const ESCAPES: Record<string, string> = { '\\': '\\', t: '\t', n: '\n', r: '\r', b: '\b', f: '\f', v: '\v' };

function decodeField(raw: string): string | null {
  if (raw === '\\N') return null;
  if (!raw.includes('\\')) return raw;
  return raw.replace(/\\(.)/gs, (_m, ch: string) => ESCAPES[ch] ?? ch);
}

// Reads the COPY ... FROM stdin blocks of a plain-SQL dump. Only public.* and auth.users are kept.
export function parseCopyBlocks(sql: string): Map<string, CopyBlock> {
  const blocks = new Map<string, CopyBlock>();
  let current: CopyBlock | null = null;
  let skipping = false;
  for (const rawLine of sql.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (skipping) {
      if (line === COPY_END) skipping = false;
      continue;
    }
    if (current) {
      if (line === COPY_END) current = null;
      else current.rows.push(line.split('\t').map(decodeField));
      continue;
    }
    const m = COPY_HEADER.exec(line);
    if (!m) continue;
    const name = m[1];
    if (!name.startsWith('public.') && name !== 'auth.users') {
      skipping = true;
      continue;
    }
    current = { columns: m[2].split(',').map((c) => c.trim().replace(/^"|"$/g, '')), rows: [] };
    blocks.set(name, current);
  }
  return blocks;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

// Loads the dump into the business tables and auth.users into app_users, in one transaction.
// `db` must be a single connection (one pg.Client), or begin/commit would not hold.
export async function importDump(
  db: Db,
  sql: string,
  opts: { replace: boolean },
): Promise<ImportResult> {
  const blocks = parseCopyBlocks(sql);
  const known = new Set<string>(BUSINESS_TABLES);
  for (const name of blocks.keys()) {
    if (name.startsWith('public.') && !known.has(name.slice('public.'.length))) {
      throw new Error(`Dump has a table with no destination: ${name}`);
    }
  }
  const customers = blocks.get('public.customers');
  if (customers) {
    const idx = customers.columns.indexOf('property_location');
    if (idx >= 0 && customers.rows.some((r) => r[idx] !== null)) {
      throw new Error('Dump has customers with a property_location, which the new schema would lose');
    }
  }

  const counts: Record<string, number> = {};
  const users: ImportResult['users'] = { imported: [], skipped: [] };
  await db.query('begin');
  try {
    if (opts.replace) {
      await db.query(`truncate ${BUSINESS_TABLES.map((t) => `public.${t}`).join(', ')} cascade`);
    } else {
      for (const t of BUSINESS_TABLES) {
        const r = await db.query<{ found: boolean }>(`select exists (select 1 from public.${t}) as found`);
        if (r.rows[0].found) throw new Error(`Database is not empty (public.${t} has rows); use --replace to overwrite`);
      }
    }

    for (const t of BUSINESS_TABLES) {
      const block = blocks.get(`public.${t}`);
      if (!block) continue;
      const cols = block.columns.map(quoteIdent).join(', ');
      const marks = block.columns.map((_c, i) => `$${i + 1}`).join(', ');
      const stmt = `insert into public.${t} (${cols}) values (${marks})`;
      for (const r of block.rows) await insertRow(db, `public.${t}`, stmt, r);
      counts[t] = block.rows.length;
    }

    // The old app removed a customer by setting deleted_at; the new one archives. Do it once, after the
    // schedules are in, so the archive trigger pauses them (a schedule cannot be inserted active for an
    // archived customer).
    if (blocks.has('public.customers')) {
      await db.query('update public.customers set archived_at = deleted_at where deleted_at is not null and archived_at is null');
    }

    const authUsers = blocks.get('auth.users');
    if (authUsers) {
      const col = (n: string) => {
        const i = authUsers.columns.indexOf(n);
        if (i < 0) throw new Error(`auth.users is missing column ${n}`);
        return i;
      };
      const iId = col('id');
      const iEmail = col('email');
      const iHash = col('encrypted_password');
      const iCreated = col('created_at');
      const iDeleted = col('deleted_at');
      const iConfirmed = col('email_confirmed_at');
      const iBanned = col('banned_until');
      const iAnon = col('is_anonymous');
      const iSso = col('is_sso_user');
      const now = Date.now();
      for (const r of authUsers.rows) {
        const email = r[iEmail];
        const reason =
          r[iDeleted] !== null ? 'deleted'
          : email === null ? 'no email'
          : r[iHash] === null ? 'no password'
          : r[iConfirmed] === null ? 'email not confirmed'
          : r[iBanned] !== null && isFutureOrUnparseable(r[iBanned], now) ? 'banned'
          : r[iAnon] === 't' ? 'anonymous'
          : r[iSso] === 't' ? 'sso user'
          : null;
        if (reason) {
          users.skipped.push({ email, reason });
          continue;
        }
        const res = await insertRow(
          db,
          'app_users',
          `insert into app_users (id, email, password_hash, created_at) values ($1, lower($2), $3, $4)
           on conflict do nothing returning id`,
          [r[iId], email, r[iHash], r[iCreated]],
        );
        if (res.rows.length > 0) users.imported.push(email!.toLowerCase());
        else users.skipped.push({ email, reason: 'already exists' });
      }
      counts.app_users = users.imported.length;
    }
    await db.query('commit');
  } catch (err) {
    await db.query('rollback');
    throw err;
  }
  return { counts, users };
}

// Postgres error messages can quote the offending cell value, so insert failures are
// rethrown naming only the table and SQLSTATE; the original rides along as `cause`.
async function insertRow(db: Db, table: string, stmt: string, params: (string | null)[]) {
  try {
    return await db.query(stmt, params);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    throw new Error(`insert into ${table} failed (SQLSTATE ${typeof code === 'string' ? code : 'unknown'})`, { cause: err });
  }
}

// A ban counts unless it has clearly expired; an unreadable timestamp fails closed.
function isFutureOrUnparseable(value: string, now: number): boolean {
  const iso = value.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00');
  const t = Date.parse(iso);
  return Number.isNaN(t) || t > now;
}
