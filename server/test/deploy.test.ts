import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createShutdown } from '../src/shutdown.ts';

const json = (f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));

test('railway starts node directly on Node 24', () => {
  assert.equal(json('railway.json').deploy.startCommand, 'node src/index.ts');
  const pkg = json('package.json');
  assert.equal(pkg.engines.node, '24.x');
  assert.equal(pkg.scripts.start, 'node src/index.ts');
});

test('shutdown runs once: a second signal is ignored', async () => {
  let closes = 0;
  let ends = 0;
  const exits: number[] = [];
  let closeCb: (() => void) | undefined;
  const server = {
    close(cb: () => void) {
      closes++;
      closeCb = cb;
    },
    closeIdleConnections() {},
  };
  const db = { end: async () => void ends++ };
  const shutdown = createShutdown(server, db, (code) => void exits.push(code), 60_000);
  shutdown();
  shutdown();
  shutdown();
  assert.equal(closes, 1);
  closeCb!();
  await new Promise((r) => setImmediate(r));
  assert.equal(ends, 1);
  assert.deepEqual(exits, [0]);
});
