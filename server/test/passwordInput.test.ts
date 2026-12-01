import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GIT_BASH_REFUSAL, applyKeys, cliDatabaseUrl, pipedInputRefusal } from '../scripts/passwordInput.ts';

test('applyKeys: printable text accumulates, Enter finishes, Backspace deletes', () => {
  assert.deepEqual(applyKeys('', 'abc'), { value: 'abc' });
  assert.deepEqual(applyKeys('ab', 'c\r'), { value: 'abc', done: 'enter' });
  assert.deepEqual(applyKeys('ab', 'c\nignored'), { value: 'abc', done: 'enter' });
  assert.deepEqual(applyKeys('abc', '\x7f'), { value: 'ab' });
  assert.deepEqual(applyKeys('abc', '\b\bz'), { value: 'az' });
  assert.deepEqual(applyKeys('', '\x7f'), { value: '' });
  assert.deepEqual(applyKeys('', 'pässwörd😀'), { value: 'pässwörd😀' });
});

test('applyKeys: Ctrl-C and Ctrl-D cancel', () => {
  assert.deepEqual(applyKeys('abc', '\x03'), { value: 'abc', done: 'cancel' });
  assert.deepEqual(applyKeys('abc', 'd\x04e'), { value: 'abcd', done: 'cancel' });
});

test('applyKeys: other control characters and escape sequences are ignored', () => {
  assert.deepEqual(applyKeys('', 'a\x01\x02\t\x1a\x00b'), { value: 'ab' });
  // Arrow keys (CSI), F1 (SS3), Delete (CSI with params), alt+x, a bare trailing ESC.
  assert.deepEqual(applyKeys('', 'a\x1b[Ab\x1b[Dc'), { value: 'abc' });
  assert.deepEqual(applyKeys('', 'a\x1bOPb'), { value: 'ab' });
  assert.deepEqual(applyKeys('', 'a\x1b[3~b\x1b[1;5Cc'), { value: 'abc' });
  assert.deepEqual(applyKeys('', 'a\x1bxb'), { value: 'ab' });
  assert.deepEqual(applyKeys('a', '\x1b'), { value: 'a' });
});

test('pipedInputRefusal: refuses non-TTY Git Bash on Windows unless deliberately piped', () => {
  const gitBash = { MSYSTEM: 'MINGW64' };
  assert.equal(pipedInputRefusal({ isTTY: false, platform: 'win32', env: gitBash }), GIT_BASH_REFUSAL);
  assert.equal(
    GIT_BASH_REFUSAL,
    "Run this from PowerShell or Windows Terminal, or prefix with winpty, so the password isn't shown on screen.",
  );
  assert.equal(pipedInputRefusal({ isTTY: false, platform: 'win32', env: { ...gitBash, SET_PASSWORD_ALLOW_PIPE: '1' } }), null);
  assert.equal(pipedInputRefusal({ isTTY: true, platform: 'win32', env: gitBash }), null);
  assert.equal(pipedInputRefusal({ isTTY: false, platform: 'win32', env: {} }), null);
  assert.equal(pipedInputRefusal({ isTTY: false, platform: 'linux', env: gitBash }), null);
});

test('cliDatabaseUrl prefers DATABASE_PUBLIC_URL and fails clearly when neither is set', () => {
  assert.equal(cliDatabaseUrl({ DATABASE_PUBLIC_URL: 'pub', DATABASE_URL: 'priv' }), 'pub');
  assert.equal(cliDatabaseUrl({ DATABASE_URL: 'priv' }), 'priv');
  assert.throws(() => cliDatabaseUrl({}), /DATABASE_PUBLIC_URL/);
});
