export const SESSION_COOKIE_NAME = 'alc_session';
const NAME = SESSION_COOKIE_NAME;
const MAX_AGE = 2592000; // 30 days

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (!key) continue;
    const raw = part.slice(i + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function build(value: string, maxAge: number, secure: boolean): string {
  return [
    `${NAME}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${maxAge}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

export function sessionCookie(token: string, secure: boolean): string {
  return build(token, MAX_AGE, secure);
}

export function clearSessionCookie(secure: boolean): string {
  return build('', 0, secure);
}
