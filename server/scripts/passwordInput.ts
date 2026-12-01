// Pure helpers for scripts/set-password.ts, kept separate so they can be tested
// without a terminal or a database.

export const GIT_BASH_REFUSAL =
  "Run this from PowerShell or Windows Terminal, or prefix with winpty, so the password isn't shown on screen.";

// `railway run` injects the service's private DATABASE_URL, which a laptop can't resolve,
// so the public URL wins when both are present. An empty value counts as unset.
export function cliDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const url = env.DATABASE_PUBLIC_URL || env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'DATABASE_PUBLIC_URL (or DATABASE_URL) is required. From a laptop use the Postgres service\'s public URL: ' +
        'railway run --service <api> node scripts/set-password.ts <email>, with DATABASE_PUBLIC_URL referenced on that service.',
    );
  }
  return url;
}

// Git Bash's terminal (mintty) is not a TTY to Node, so the piped path would be taken and
// the typed password echoed on screen. Returns the refusal message, or null to proceed.
export function pipedInputRefusal(opts: { isTTY: boolean; platform: string; env: NodeJS.ProcessEnv }): string | null {
  const { isTTY, platform, env } = opts;
  if (isTTY || platform !== 'win32' || !env.MSYSTEM) return null;
  if (env.SET_PASSWORD_ALLOW_PIPE === '1') return null;
  return GIT_BASH_REFUSAL;
}

export type KeyResult = { value: string; done?: 'enter' | 'cancel' };

const isFinalByte = (ch: string) => ch >= '\x40' && ch <= '\x7e';

// Applies one raw-mode stdin chunk to the hidden value. Enter (\r or \n) finishes,
// Backspace (\x7f or \b) deletes, Ctrl-C (\x03) and Ctrl-D (\x04) cancel. Every other
// control character (< 0x20) is ignored, as are escape sequences (arrow keys etc.).
// Anything after Enter or a cancel in the same chunk is dropped.
export function applyKeys(value: string, chunk: string): KeyResult {
  const chars = Array.from(chunk);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\r' || ch === '\n') return { value, done: 'enter' };
    if (ch === '\x03' || ch === '\x04') return { value, done: 'cancel' };
    if (ch === '\x7f' || ch === '\b') {
      value = Array.from(value).slice(0, -1).join('');
      continue;
    }
    if (ch === '\x1b') {
      const next = chars[i + 1];
      if (next === '[') {
        // CSI: ESC [ params... final byte (0x40-0x7e).
        i += 2;
        while (i < chars.length && !isFinalByte(chars[i])) i++;
      } else if (next === 'O') {
        i += 2; // SS3: ESC O <one char>, e.g. F1-F4.
      } else if (next !== undefined) {
        i += 1; // ESC <char>: an Alt-modified key.
      }
      continue;
    }
    if (ch < '\x20') continue;
    value += ch;
  }
  return { value };
}
