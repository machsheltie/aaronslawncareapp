// Creates or updates an app user's password.
//
// Usage, from PowerShell or Windows Terminal (not Git Bash, which would echo the password):
//   railway run --service <api> node scripts/set-password.ts <email>
//
// `railway run` injects the service's private DATABASE_URL, which a laptop can't reach, so
// this reads DATABASE_PUBLIC_URL first (reference the Postgres service's public URL on the
// API service), then falls back to DATABASE_URL.
//
// Piping a password in (echo pw | node scripts/set-password.ts <email>) works everywhere
// except Git Bash on Windows, where SET_PASSWORD_ALLOW_PIPE=1 is needed to say it's deliberate.
import readline from 'node:readline';
import { createPgDb } from '../src/db.ts';
import { runMigrations } from '../src/migrate.ts';
import { setPassword, MIN_PASSWORD_LENGTH } from '../src/auth/setPassword.ts';
import { applyKeys, cliDatabaseUrl, pipedInputRefusal } from './passwordInput.ts';

function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    process.stderr.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const done = (fn: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      fn();
    };
    const onData = (chunk: string) => {
      const res = applyKeys(value, chunk);
      value = res.value;
      if (res.done === 'enter') done(() => resolve(value));
      else if (res.done === 'cancel') done(() => reject(new Error('Cancelled')));
    };
    stdin.on('data', onData);
  });
}

async function readPiped(): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    rl.close();
    return line;
  }
  return '';
}

async function getPassword(): Promise<string> {
  const isTTY = process.stdin.isTTY === true;
  const refusal = pipedInputRefusal({ isTTY, platform: process.platform, env: process.env });
  if (refusal) throw new Error(refusal);
  if (!isTTY) return readPiped();
  const first = await readHidden('New password: ');
  const second = await readHidden('Repeat password: ');
  if (first !== second) throw new Error('Passwords do not match');
  return first;
}

async function main(): Promise<void> {
  const email = process.argv[2];
  if (!email) throw new Error('Usage: node scripts/set-password.ts <email>');
  const databaseUrl = cliDatabaseUrl(process.env);
  const password = await getPassword();
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  const db = createPgDb(databaseUrl);
  try {
    await runMigrations(db, new URL('../migrations/', import.meta.url));
    console.log(await setPassword(db, email, password));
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
