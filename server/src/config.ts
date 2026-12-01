export type Config = {
  databaseUrl: string;
  appOrigin: string;
  port: number;
  cookieSecure: boolean;
  trustedProxyHops: number;
};

// The browser's Origin header is scheme://host[:port] with no trailing slash, so
// 'https://x.netlify.app/' must become 'https://x.netlify.app' or every write is rejected.
function normalizeOrigin(value: string): string {
  const fail = () => {
    throw new Error(`APP_ORIGIN must be an http(s) origin like https://example.com, got ${JSON.stringify(value)}`);
  };
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return fail();
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return fail();
  // href keeps any path, query, hash (even an empty '?' or '#') and credentials, so this
  // only holds for a bare origin, with or without the trailing slash.
  if (url.href !== url.origin + '/') return fail();
  return url.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const databaseUrl = env.DATABASE_URL;
  const appOrigin = env.APP_ORIGIN;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  if (!appOrigin) throw new Error('APP_ORIGIN is required');
  const hopsRaw = env.TRUSTED_PROXY_HOPS ?? '1';
  const trustedProxyHops = Number(hopsRaw);
  if (!/^\d+$/.test(hopsRaw.trim()) || trustedProxyHops < 1) {
    throw new Error('TRUSTED_PROXY_HOPS must be an integer >= 1');
  }
  return {
    databaseUrl,
    appOrigin: normalizeOrigin(appOrigin),
    port: env.PORT ? Number(env.PORT) : 3000,
    cookieSecure: env.COOKIE_SECURE !== 'false',
    trustedProxyHops,
  };
}
