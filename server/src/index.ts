import http from 'node:http';
import { loadConfig } from './config.ts';
import { createPgDb } from './db.ts';
import { runMigrations } from './migrate.ts';
import { createApp } from './app.ts';
import { getSessionUser } from './auth/sessions.ts';
import { registerAuthRoutes } from './auth/routes.ts';
import { QUERYABLE_TABLES, loadSchema } from './query/schema.ts';
import { registerQueryRoutes } from './query/routes.ts';
import { registerStorageRoutes } from './storage/routes.ts';
import { createShutdown } from './shutdown.ts';

const config = loadConfig(process.env);
const db = createPgDb(config.databaseUrl);
await runMigrations(db, new URL('../migrations/', import.meta.url));
const schema = await loadSchema(db, QUERYABLE_TABLES);

const app = createApp({
  db,
  config,
  resolveUser: (token) => getSessionUser(db, token, new Date()),
  routes: (r) => {
    registerAuthRoutes(r, { db, config });
    registerQueryRoutes(r, { db, schema });
    registerStorageRoutes(r, { db, config });
  },
});

const server = http.createServer(app);
server.listen(config.port, () => {
  console.log(`listening on ${config.port}; tables: ${Object.keys(schema.columns).join(', ')}`);
});

const shutdown = createShutdown(server, db);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
