import { test } from 'node:test';
import assert from 'node:assert/strict';
import { todayInLouisville, louisvilleYmd, addDays } from '../src/dates.ts';

test('todayInLouisville is the Louisville date, not the UTC date', () => {
  assert.equal(todayInLouisville(new Date('2026-12-02T03:30:00Z')), '2026-12-01'); // 10:30 pm EST
  assert.equal(todayInLouisville(new Date('2026-06-04T00:30:00Z')), '2026-06-03'); // 8:30 pm EDT
  assert.equal(todayInLouisville(new Date('2027-01-01T04:00:00Z')), '2026-12-31'); // Dec 31, 11 pm
  assert.equal(todayInLouisville(new Date('2026-01-16T04:30:00Z')), '2026-01-15'); // 11:30 pm EST
});

test('the day rolls over at local midnight, including the DST change days', () => {
  assert.equal(louisvilleYmd(new Date('2026-12-01T04:59:59Z')), '2026-11-30');
  assert.equal(louisvilleYmd(new Date('2026-12-01T05:00:00Z')), '2026-12-01');
  assert.equal(louisvilleYmd(new Date('2026-03-08T07:00:00Z')), '2026-03-08'); // 3:00 am EDT, after spring-forward
  assert.equal(louisvilleYmd(new Date('2026-03-09T03:59:00Z')), '2026-03-08'); // 11:59 pm EDT
  assert.equal(louisvilleYmd(new Date('2026-11-01T06:30:00Z')), '2026-11-01'); // 1:30 am EST, second pass
  assert.equal(louisvilleYmd(new Date('2026-11-02T04:59:00Z')), '2026-11-01'); // 11:59 pm EST
});

test('addDays is calendar arithmetic across both DST changes and year ends', () => {
  assert.equal(addDays('2026-03-05', 7), '2026-03-12');
  assert.equal(addDays('2026-03-08', 1), '2026-03-09');
  assert.equal(addDays('2026-10-28', 7), '2026-11-04');
  assert.equal(addDays('2026-11-01', -1), '2026-10-31');
  assert.equal(addDays('2026-12-31', 7), '2027-01-07');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.throws(() => addDays('12/31/2026', 1));
  assert.throws(() => addDays('2026-12-31', 1.5));
});
