// carries: packages/contract/src/users.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayNameIssue, isUserKind, isUserRole, userEmailRequired, validUserEmail } from '../src/users.ts';

test('a display name is non-blank, at most 64 characters and without control characters', { timeout: 10_000 }, () => {
  assert.equal(displayNameIssue('张三'), undefined);
  assert.equal(displayNameIssue('x'.repeat(64)), undefined);
  assert.equal(displayNameIssue('  '), 'blank');
  assert.equal(displayNameIssue(''), 'blank');
  assert.equal(displayNameIssue('x'.repeat(65)), 'long');
  assert.equal(displayNameIssue('a\tb'), 'control');
  assert.equal(displayNameIssue(`a${'x'.repeat(64)}`), 'long');
});

test('a user email is one address of at most 254 characters, required for humans', { timeout: 10_000 }, () => {
  for (const email of ['a@example.test', 'first.last+tag@sub.example.test']) assert.equal(validUserEmail(email), true, email);
  for (const email of ['', 'a@b@c.test', 'a @b.test', 'a@', '@b.test', `${'a'.repeat(250)}@b.test`]) {
    assert.equal(validUserEmail(email), false, JSON.stringify(email));
  }
  assert.equal(userEmailRequired('human', ''), true);
  assert.equal(userEmailRequired('human', undefined), true);
  assert.equal(userEmailRequired('human', 'a@example.test'), false);
  assert.equal(userEmailRequired('machine', ''), false);
  assert.equal(userEmailRequired('machine', undefined), false);
});

test('user kinds and roles accept only the values AIHub holds', { timeout: 10_000 }, () => {
  assert.equal(isUserKind('human'), true);
  assert.equal(isUserKind('machine'), true);
  for (const value of ['admin', '', undefined, 1]) assert.equal(isUserKind(value), false, String(value));
  assert.equal(isUserRole('writer'), true);
  assert.equal(isUserRole('admin'), true);
  for (const value of ['viewer', '', undefined, 1]) assert.equal(isUserRole(value), false, String(value));
});
