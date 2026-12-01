import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSelect } from '../src/query/parseSelect.ts';

function badSelect(s: string) {
  return (e: unknown) =>
    e instanceof Error && (e as { status?: number }).status === 400 && (e as { code?: string }).code === 'BAD_SELECT';
}

test('star with embed', () => {
  assert.deepEqual(parseSelect('*, customers(name, phone)'), {
    cols: '*',
    embeds: [{ rel: 'customers', cols: ['name', 'phone'] }],
  });
});

test('plain columns', () => {
  assert.deepEqual(parseSelect('id, scheduled_date'), { cols: ['id', 'scheduled_date'], embeds: [] });
});

test('empty or whitespace means star', () => {
  assert.deepEqual(parseSelect(''), { cols: '*', embeds: [] });
  assert.deepEqual(parseSelect('   '), { cols: '*', embeds: [] });
});

test('whitespace tolerated and star inside embed', () => {
  assert.deepEqual(parseSelect('  id ,  customers ( * )  '), {
    cols: ['id'],
    embeds: [{ rel: 'customers', cols: '*' }],
  });
});

test('embed only gives no top-level columns', () => {
  assert.deepEqual(parseSelect('customers(name)'), {
    cols: [],
    embeds: [{ rel: 'customers', cols: ['name'] }],
  });
});

test('duplicate columns and multiple embeds', () => {
  assert.deepEqual(parseSelect('id, id, a(x), b(*)'), {
    cols: ['id', 'id'],
    embeds: [
      { rel: 'a', cols: ['x'] },
      { rel: 'b', cols: '*' },
    ],
  });
});

test('rejects bad input with 400 BAD_SELECT', () => {
  for (const s of [
    'a(b(c))',
    'a()',
    'name; drop',
    'Name',
    '1abc',
    'a(',
    'a)',
    'a(b',
    'id,',
    ',id',
    'id,,name',
    'a(b)c',
    'a(b),',
    '"id"',
    'a:b',
    'a!inner(b)',
    'a(b,)',
  ]) {
    assert.throws(() => parseSelect(s), badSelect(s), `should reject: ${s}`);
  }
});
