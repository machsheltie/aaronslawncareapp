import { createPgDb } from '../src/db.ts';
import { unlockLogin } from '../src/auth/unlockLogin.ts';
import { cliDatabaseUrl } from './passwordInput.ts';

// Clears the failed-login lockout for an email (and, with --ip, for an IP address).
//
// Usage, from PowerShell or Windows Terminal:
//   railway run --service <api> node scripts/unlock-login.ts <email> [--ip <address>] [--dry-run]
//
// --dry-run reports how many failed attempts would be cleared and deletes nothing.
// Like set-password.ts it reads DATABASE_PUBLIC_URL first, then DATABASE_URL.

function parseArgs(argv: string[]): { email: string; ip?: string; dryRun: boolean } {
  let email: string | undefined;
  let ip: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') dryRun = true;
    else if (a === '--ip') {
      ip = argv[++i];
      if (!ip) throw new Error('--ip needs an address');
    } else if (a.startsWith('--')) throw new Error(`Unknown option ${a}`);
    else if (email === undefined) email = a;
    else throw new Error('Only one email may be given');
  }
  if (!email) throw new Error('Usage: node scripts/unlock-login.ts <email> [--ip <address>] [--dry-run]');
  return { email, ip, dryRun };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let databaseUrl: string;
  try {
    databaseUrl = cliDatabaseUrl(process.env);
  } catch {
    throw new Error(
      "DATABASE_PUBLIC_URL (or DATABASE_URL) is required. Run it through Railway so the database URL is injected: " +
        'railway run --service <api> node scripts/unlock-login.ts <email> [--ip <address>] [--dry-run]',
    );
  }
  const db = createPgDb(databaseUrl);
  try {
    const res = await unlockLogin(db, args.email, { ip: args.ip, dryRun: args.dryRun });
    const target = res.ip ? `${res.email} and ${res.ip}` : res.email;
    console.log(
      args.dryRun
        ? `Dry run: ${res.matched} failed attempt(s) would be cleared for ${target}. Nothing was deleted.`
        : `Cleared ${res.deleted} failed attempt(s) for ${target}.`,
    );
  } finally {
    await db.end();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
