// carries: packages/ui/src/session/session-activity.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '@polyforge/contract';
import { withStarted } from '../src/session/session-activity.ts';
import type { SessionActivity } from '../src/session/session-activity.ts';

const row = (id: string, startedBy?: string): Session => ({ id, title: id, cwd: '/w/a', harness: 'pi', archived: false, workspace: '/w/a', general: false, startedBy });
const rows = [row('own'), row('a', 'own'), row('b', 'own'), row('other')];
const own = (activity: Record<string, SessionActivity>) => withStarted(id => activity[id], rows)('own');

test('a session shows that one it started waits for its user, whatever it does itself', () => {
  assert.equal(own({ a: 'running', b: 'awaiting' }), 'awaiting');
  assert.equal(own({ own: 'running', b: 'awaiting' }), 'awaiting');
});

test('a session at rest shows the work of those it started as background work, one at work its own', () => {
  assert.equal(own({ a: 'running' }), 'background');
  assert.equal(own({ own: 'unread', b: 'background' }), 'background');
  assert.equal(own({ own: 'running', a: 'running' }), 'running');
  assert.equal(own({ own: 'awaiting', a: 'running' }), 'awaiting');
});

test('those it started at rest change nothing, nor do sessions of others', () => {
  assert.equal(own({}), undefined);
  assert.equal(own({ own: 'unread', a: 'unread' }), 'unread');
  assert.equal(own({ a: 'unread', other: 'running' }), undefined);
});
