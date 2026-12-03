import http from 'node:http';
import Stripe from 'stripe';
import { featureSummary, loadConfig } from './config.ts';
import { createPgDb } from './db.ts';
import { runMigrations } from './migrate.ts';
import { createApp } from './app.ts';
import { getSessionUser } from './auth/sessions.ts';
import { registerAuthRoutes } from './auth/routes.ts';
import { loadTrustedDeviceSecret } from './auth/trustedDevice.ts';
import { QUERYABLE_TABLES, loadSchema } from './query/schema.ts';
import { registerQueryRoutes } from './query/routes.ts';
import { registerQuoteVisitRoutes } from './quoteVisits/routes.ts';
import { registerStorageRoutes } from './storage/routes.ts';
import { registerStripeRoutes } from './stripe/routes.ts';
import { createShutdown } from './shutdown.ts';

const config = loadConfig(process.env);
const trustedDeviceSecret = loadTrustedDeviceSecret(process.env);
console.log(featureSummary(config));
console.log(`trusted devices: ${trustedDeviceSecret ? 'on' : 'off'}`);
const db = createPgDb(config.databaseUrl);
await runMigrations(db, new URL('../migrations/', import.meta.url));
const schema = await loadSchema(db, QUERYABLE_TABLES);
const stripe = config.stripe
  ? new Stripe(config.stripe.secretKey, {
      // Pinned: the account's webhook payloads and the app depend on 2023-10-16; the SDK's types
      // only accept its own latest version string.
      apiVersion: '2023-10-16' as Stripe.LatestApiVersion,
    })
  : null;

const app = createApp({
  db,
  config,
  resolveUser: (token) => getSessionUser(db, token, new Date()),
  routes: (r) => {
    registerAuthRoutes(r, { db, config, trustedDeviceSecret });
    registerQueryRoutes(r, { db, schema });
    registerQuoteVisitRoutes(r, { db });
    registerStorageRoutes(r, { db, config });
    registerStripeRoutes(r, { db, config, stripe, publicOrigin: config.appOrigin });
  },
});

const server = http.createServer(app);
server.listen(config.port, () => {
  console.log(`listening on ${config.port}; tables: ${Object.keys(schema.columns).join(', ')}`);
});

const shutdown = createShutdown(server, db);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
