export type Config = {
  databaseUrl: string;
  appOrigin: string;
  port: number;
  cookieSecure: boolean;
  // Shared secret for Netlify's signed /api/* proxy (NETLIFY_PROXY_SECRET). Only a request carrying a
  // valid x-nf-sign made with it may name the client IP (x-nf-client-connection-ip). Null when unset
  // or shorter than 32 characters: then no header is trusted and every caller is keyed by the socket
  // address (fail closed).
  netlifyProxySecret: string | null;
  // Railway bucket (S3 API). Null unless all four S3_* settings are set; storage routes then answer 503.
  storage: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string } | null;
  // HMAC key for invoice photo links (/api/p). Null disables them.
  photoLinkSecret: string | null;
  // Null unless STRIPE_SECRET_KEY is set; Stripe routes then answer 503. The webhook route also
  // needs STRIPE_WEBHOOK_SECRET.
  stripe: { secretKey: string; webhookSecret: string | null } | null;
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

function loadStorage(env: NodeJS.ProcessEnv): Config['storage'] {
  const endpoint = env.S3_ENDPOINT;
  const bucket = env.S3_BUCKET;
  const accessKeyId = env.S3_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  let url: URL | undefined;
  try {
    url = new URL(endpoint);
  } catch {}
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new Error(`S3_ENDPOINT must be an http(s) URL like https://t3.storageapi.dev, got ${JSON.stringify(endpoint)}`);
  }
  return { endpoint, bucket, accessKeyId, secretAccessKey };
}

const MIN_PROXY_SECRET_LENGTH = 32;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const databaseUrl = env.DATABASE_URL;
  const appOrigin = env.APP_ORIGIN;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  if (!appOrigin) throw new Error('APP_ORIGIN is required');
  const proxySecret = env.NETLIFY_PROXY_SECRET;
  return {
    databaseUrl,
    appOrigin: normalizeOrigin(appOrigin),
    port: env.PORT ? Number(env.PORT) : 3000,
    cookieSecure: env.COOKIE_SECURE !== 'false',
    netlifyProxySecret: proxySecret && proxySecret.length >= MIN_PROXY_SECRET_LENGTH ? proxySecret : null,
    storage: loadStorage(env),
    photoLinkSecret: env.PHOTO_LINK_SECRET || null,
    stripe: env.STRIPE_SECRET_KEY
      ? { secretKey: env.STRIPE_SECRET_KEY, webhookSecret: env.STRIPE_WEBHOOK_SECRET || null }
      : null,
  };
}

/** One boot-log line saying which optional features are configured. Never includes a secret. */
export function featureSummary(config: Config): string {
  const flag = (on: boolean) => (on ? 'on' : 'off');
  const parts = [
    `storage=${flag(config.storage !== null)}`,
    `stripe=${flag(config.stripe !== null)}`,
    `webhook=${flag(config.stripe?.webhookSecret != null)}`,
    `photoLinks=${flag(config.photoLinkSecret !== null)}`,
    `proxySignature=${flag(config.netlifyProxySecret !== null)}`,
  ];
  return `features: ${parts.join(' ')}`;
}
