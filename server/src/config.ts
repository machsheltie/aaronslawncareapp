export type Config = {
  databaseUrl: string;
  appOrigin: string;
  port: number;
  cookieSecure: boolean;
  trustedProxyHops: number;
};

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
    appOrigin,
    port: env.PORT ? Number(env.PORT) : 3000,
    cookieSecure: env.COOKIE_SECURE !== 'false',
    trustedProxyHops,
  };
}
