import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyNetlifySignature } from '../src/http/netlifySignature.ts';
import { featureSummary, loadConfig } from '../src/config.ts';
import { PROXY_SECRET, netlifySign } from './helpers.ts';

const now = () => Date.now();
const nowS = () => Math.floor(Date.now() / 1000);

test('a Netlify signature made with the configured secret and not yet expired is valid', () => {
  assert.equal(verifyNetlifySignature(netlifySign(PROXY_SECRET), PROXY_SECRET, now()), true);
});

test('no signature, or no configured secret, is never valid (fail closed)', () => {
  assert.equal(verifyNetlifySignature(undefined, PROXY_SECRET, now()), false);
  assert.equal(verifyNetlifySignature('', PROXY_SECRET, now()), false);
  assert.equal(verifyNetlifySignature(netlifySign(PROXY_SECRET), null, now()), false);
});

test('a signature made with another secret is invalid', () => {
  assert.equal(verifyNetlifySignature(netlifySign('another-secret-another-secret-another-1'), PROXY_SECRET, now()), false);
});

test('an expired signature is invalid, including one that expires this very second', () => {
  assert.equal(verifyNetlifySignature(netlifySign(PROXY_SECRET, { exp: nowS() - 3600 }), PROXY_SECRET, now()), false);
  assert.equal(verifyNetlifySignature(netlifySign(PROXY_SECRET, { exp: nowS() }), PROXY_SECRET, nowS() * 1000), false);
  // and a later clock makes a fresh one expire
  const fresh = netlifySign(PROXY_SECRET, { exp: nowS() + 60 });
  assert.equal(verifyNetlifySignature(fresh, PROXY_SECRET, now()), true);
  assert.equal(verifyNetlifySignature(fresh, PROXY_SECRET, now() + 61_000), false);
});

test('a signature without a numeric exp, or not issued by netlify, is invalid', () => {
  for (const claims of [{ exp: undefined }, { exp: String(nowS() + 300) }, { exp: null }, { iss: 'someone-else' }, { iss: undefined }]) {
    assert.equal(verifyNetlifySignature(netlifySign(PROXY_SECRET, claims), PROXY_SECRET, now()), false, JSON.stringify(claims));
  }
});

test('only HS256 is accepted (no alg none, no other algorithm)', () => {
  assert.equal(verifyNetlifySignature(netlifySign(PROXY_SECRET, {}, { alg: 'HS512', typ: 'JWT' }), PROXY_SECRET, now()), false);
  assert.equal(verifyNetlifySignature(netlifySign(PROXY_SECRET, {}, { typ: 'JWT' }), PROXY_SECRET, now()), false);
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'none' })}.${b64({ iss: 'netlify', exp: nowS() + 300 })}.`;
  assert.equal(verifyNetlifySignature(unsigned, PROXY_SECRET, now()), false);
});

test('a tampered payload or signature is invalid', () => {
  const good = netlifySign(PROXY_SECRET);
  const [h, p, s] = good.split('.');
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const longer = b64({ iss: 'netlify', exp: nowS() + 999_999 });
  assert.equal(verifyNetlifySignature(`${h}.${longer}.${s}`, PROXY_SECRET, now()), false);
  const flipped = s.slice(0, -2) + (s.endsWith('AA') ? 'BB' : 'AA');
  assert.equal(verifyNetlifySignature(`${h}.${p}.${flipped}`, PROXY_SECRET, now()), false);
  assert.equal(verifyNetlifySignature(`${h}.${p}.${s.slice(0, 10)}`, PROXY_SECRET, now()), false);
});

test('malformed values are invalid and never throw', () => {
  const hs = (input: string) => createHmac('sha256', PROXY_SECRET).update(input).digest('base64url');
  const notJson = `${Buffer.from('{nope').toString('base64url')}.${Buffer.from('[]').toString('base64url')}`;
  const arrayPayload = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from('[1]').toString('base64url')}`;
  for (const v of [
    'garbage',
    'a.b',
    'a.b.c.d',
    '..',
    `${notJson}.${hs(notJson)}`,
    `${arrayPayload}.${hs(arrayPayload)}`,
    'x'.repeat(20_000),
    `${netlifySign(PROXY_SECRET)}, ${netlifySign(PROXY_SECRET)}`, // a header sent twice is joined by Node
  ]) {
    assert.equal(verifyNetlifySignature(v, PROXY_SECRET, now()), false, v.slice(0, 40));
  }
});

test('NETLIFY_PROXY_SECRET: missing or shorter than 32 characters is unset (fail closed)', () => {
  const base = { DATABASE_URL: 'd', APP_ORIGIN: 'https://x.netlify.app' };
  assert.equal(loadConfig(base).netlifyProxySecret, null);
  assert.equal(loadConfig({ ...base, NETLIFY_PROXY_SECRET: '' }).netlifyProxySecret, null);
  assert.equal(loadConfig({ ...base, NETLIFY_PROXY_SECRET: 'short' }).netlifyProxySecret, null);
  assert.equal(loadConfig({ ...base, NETLIFY_PROXY_SECRET: PROXY_SECRET }).netlifyProxySecret, PROXY_SECRET);
});

test('the boot log says whether proxy signatures are checked, never the secret', () => {
  const base = { DATABASE_URL: 'd', APP_ORIGIN: 'https://x.netlify.app' };
  const on = featureSummary(loadConfig({ ...base, NETLIFY_PROXY_SECRET: PROXY_SECRET }));
  assert.match(on, /proxySignature=on/);
  assert.ok(!on.includes(PROXY_SECRET));
  assert.match(featureSummary(loadConfig(base)), /proxySignature=off/);
});
