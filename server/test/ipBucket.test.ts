import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ipBucketKey } from '../src/http/ipBucket.ts';

test('an IPv6 address is reduced to its /64 prefix, in one canonical spelling', () => {
  const same = ['2001:db8:abcd:12::1', '2001:0db8:abcd:0012:ffff:ffff:ffff:ffff', '2001:DB8:ABCD:12:1:2:3:4', '2001:db8:abcd:12::'];
  for (const a of same) assert.equal(ipBucketKey(a), '2001:db8:abcd:12::', a);
  assert.equal(ipBucketKey('2001:db8:abcd:13::1'), '2001:db8:abcd:13::');
  assert.equal(ipBucketKey('2001:db8::1'), '2001:db8::');
  assert.equal(ipBucketKey('::1'), '::');
  assert.equal(ipBucketKey('fe80::1%eth0'), 'fe80::');
});

test('IPv4 and IPv4-mapped IPv6 addresses are unchanged', () => {
  assert.equal(ipBucketKey('1.2.3.4'), '1.2.3.4');
  assert.equal(ipBucketKey('::ffff:1.2.3.4'), '::ffff:1.2.3.4');
});

test('anything that is not an IP literal is returned as is', () => {
  assert.equal(ipBucketKey(''), '');
  assert.equal(ipBucketKey('nope'), 'nope');
});
