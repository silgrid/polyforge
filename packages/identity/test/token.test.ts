// token (polyforge#286 dev.29 K0 F4; plan-arch §3): the per-dispatch token registry. A1's spike
// tokens.test.ts, its 7 cases rewritten for mint/resolve/revokeDispatch/revokeWI: the route scope moved to the
// station's guard (E0); what stays here is the identity — a malformed, unknown or revoked token resolves to null,
// never to a face.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EnvStepToken, EnvTaskToken, TokenRegistry, type Claims } from '../src/token/index.ts';

import { identify } from '../src/socket.ts';

const disp: Claims = { cell: 'default', wi: 'wi_a', step: 's1', round: 1, spawnN: 1, kind: 'step' };
const bearer = (dispatchSecret: string) => 'Bearer ' + dispatchSecret;

test('token shape: pfst_ + 43 base64url chars, only its sha256 is kept', { timeout: 5_000 }, () => {
  const reg = new TokenRegistry();
  const dispatchSecret = reg.mint(disp);
  assert.match(dispatchSecret, /^pfst_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(reg.digests(), [createHash('sha256').update(dispatchSecret).digest('hex')]);
  assert.equal(JSON.stringify(reg.digests()).includes(dispatchSecret.slice(5)), false);
  assert.equal(reg.size(), 1);
  assert.deepEqual([EnvStepToken, EnvTaskToken], ['PF_STEP_TOKEN', 'PF_TASK_TOKEN']);
});

test('an absent or empty bearer header resolves to null without selecting the user face', { timeout: 5_000 }, () => {
  const reg = new TokenRegistry();
  reg.mint(disp);
  for (const h of [undefined, null, '', 'Bearer']) assert.equal(reg.resolve(h), null, String(h));
});

test('a step token resolves to its own claims, as a copy', { timeout: 5_000 }, () => {
  const reg = new TokenRegistry();
  const input = { ...disp };
  const h = bearer(reg.mint(input));
  input.wi = 'wi_changed';
  const c = reg.resolve(h);
  assert.deepEqual(c, disp);
  c!.step = 'mutated';
  assert.deepEqual(reg.resolve(h), disp);
});

test('a butler is scoped to its project and connection, independent of the request profile', () => {
  const registry = new TokenRegistry();
  const claims: Claims = { ...disp, kind: 'butler', project: 'alpha', cell: 'second' };
  const token = registry.mint(claims);
  assert.match(token, /^pfbt_[A-Za-z0-9_-]{43}$/);
  const who = () => identify('POST', '/run/step', bearer(token), 'other', registry);
  assert.deepEqual(who(), { kind: 'butler', claims });
  registry.revoke(token);
  assert.throws(who, /no live dispatch/);
});

test('binding and ending a session affects only the issuing dispatch, even for equal ticket ids', () => {
  const registry = new TokenRegistry();
  const first = registry.mint(disp);
  const second = registry.mint({ ...disp, cell: 'second' });
  registry.bindSession(first, 's');
  assert.equal(registry.resolve(bearer(first))?.session, 's');
  assert.equal(registry.resolve(bearer(second))?.session, undefined);
  assert.equal(registry.revoke(first), true);
  assert.equal(registry.resolve(bearer(first)), null);
  assert.equal(registry.resolve(bearer(second))?.cell, 'second');
});

test('every mint is a fresh secret: two derivations of one dispatch both resolve', { timeout: 5_000 }, () => {
  const reg = new TokenRegistry();
  const a = reg.mint(disp);
  const b = reg.mint(disp);
  assert.notEqual(a, b);
  assert.deepEqual(reg.resolve(bearer(a)), disp);
  assert.deepEqual(reg.resolve(bearer(b)), disp);
  assert.equal(reg.size(), 2);
});

test('unknown, revoked and malformed tokens fail closed (null, never a face)', { timeout: 5_000 }, () => {
  const reg = new TokenRegistry();
  const dispatchSecret = reg.mint(disp);
  const other = new TokenRegistry().mint(disp); // well-formed, never minted here
  assert.equal(reg.revokeDispatch('wi_a', 's1', 1), 1);
  assert.equal(reg.size(), 0);
  for (const h of [bearer(dispatchSecret), bearer(other), 'Bearer ', 'Bearer pfst_short', 'Basic dXNlcjpwYXNz', 'bearer ' + other, '',
    dispatchSecret, bearer(other) + ' ', bearer('pfxx_' + other.slice(5))]) {
    assert.equal(reg.resolve(h), null, JSON.stringify(h));
  }
});

test('a task token: pftk_ prefix, kind task', { timeout: 5_000 }, () => {
  const reg = new TokenRegistry();
  const h = bearer(reg.mint({ ...disp, kind: 'task' }));
  assert.match(h, /^Bearer pftk_[A-Za-z0-9_-]{43}$/);
  assert.equal(reg.resolve(h)?.kind, 'task');
  // the prefix is part of the secret: the same body under the other prefix is unknown
  assert.equal(reg.resolve('Bearer pfst_' + h.slice('Bearer pftk_'.length)), null);
});

test('revokeDispatch drops every token of a dispatch (the fence moved); revokeWI drops the work item', { timeout: 5_000 }, () => {
  const reg = new TokenRegistry();
  const t1 = reg.mint(disp);
  const t1b = reg.mint(disp);
  const t2 = reg.mint({ ...disp, spawnN: 2 });
  const t3 = reg.mint({ ...disp, step: 's2' });
  const tOther = reg.mint({ ...disp, wi: 'wi_b' });
  assert.equal(reg.revokeDispatch('wi_a', 's1', 1), 2);
  assert.equal(reg.resolve(bearer(t1)), null);
  assert.equal(reg.resolve(bearer(t1b)), null);
  assert.equal(reg.resolve(bearer(t2))?.spawnN, 2);
  assert.equal(reg.revokeDispatch('wi_a', 's1', 1), 0);
  assert.equal(reg.revokeWI('wi_a'), 2);
  assert.equal(reg.resolve(bearer(t2)), null);
  assert.equal(reg.resolve(bearer(t3)), null);
  assert.equal(reg.resolve(bearer(tOther))?.wi, 'wi_b');
  assert.equal(reg.size(), 1);
});
