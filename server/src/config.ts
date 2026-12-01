export type Config = {
  databaseUrl: string;
  appOrigin: string;
  port: number;
  cookieSecure: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const databaseUrl = env.DATABASE_URL;
  const appOrigin = env.APP_ORIGIN;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  if (!appOrigin) throw new Error('APP_ORIGIN is required');
  return {
    databaseUrl,
    appOrigin,
    port: env.PORT ? Number(env.PORT) : 3000,
    cookieSecure: env.COOKIE_SECURE !== 'false',
  };
}
