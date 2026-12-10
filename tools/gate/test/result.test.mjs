// result.test.mjs: the signed gate result (tools/gate/result.mjs): what it binds, and that a forged one is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MARKER, payloadOf, requiredGroups, ResultError, signPayload, verifyResult } from '../result.mjs';
import { createEnvelope, keyIdFor, verifyEnvelope } from '../../../apps/workstation/channel/envelope.mjs';
import { allGroups, C1, C2, gateDir, groupsTsv, keys, record, signed, tempDir } from './helpers.mjs';

const k = keys();
const required = requiredGroups(groupsTsv, false);
const check = (text, commit = C1, opts = {}) => verifyResult(text, { publicKey: k.publicPem, commit, required, ...opts });

test('a passing record signs to a result that verifies: its commit, every group, every item 0', () => {
  const r = check(signed(C1, k.privatePem));
  assert.equal(r.pass, true, r.reason);
  assert.deepEqual(r.groups, allGroups);
  assert.ok(r.items.every((i) => i.rc === '0'));
});

test('the payload starts with the type marker and binds commit, toolchain and every item, without a host path', () => {
  const p = payloadOf(record(C1));
  assert.equal(p.split('\n')[0], MARKER);
  assert.match(p, new RegExp(`^commit ${C1}$`, 'm'));
  assert.match(p, /^toolchain [0-9a-f]{64}$/m);
  assert.match(p, /^item G8\.x 0 run$/m);
  assert.doesNotMatch(p, /somewhere\/private/);
  const other = payloadOf(record(C1, { tools: ['lock\tdef', 'node\tv24.22.2'] }));
  assert.notEqual(p.match(/^toolchain .*$/m)[0], other.match(/^toolchain .*$/m)[0], 'another toolchain, another digest');
});

test('forgery 1: a result whose text was changed (an item 1 → 0) does not verify', () => {
  const text = signed(C1, k.privatePem, { rcs: { G2: '1' } }).replace('item G2.x 1 run', 'item G2.x 0 run');
  assert.throws(() => check(text), (e) => e instanceof ResultError && /does not verify/.test(e.message));
});

test('forgery 2: another commit\'s valid result is refused for this commit', () => {
  assert.throws(() => check(signed(C2, k.privatePem), C1), (e) => e instanceof ResultError && /is of commit 2{40}, not 1{40}/.test(e.message));
});

test('forgery 3: a result signed with another key, or with no signature, is refused', () => {
  const other = keys();
  assert.throws(() => check(signed(C1, other.privatePem)), /does not verify/);
  assert.throws(() => check(payloadOf(record(C1))), /no signature line/);
});

test('a valid result with a failed item, a missing group or (for a release) no release run does not pass', () => {
  let r = check(signed(C1, k.privatePem, { rcs: { G3: '1' } }));
  assert.equal(r.pass, false);
  assert.match(r.reason, /failed: G3\.x=1/);
  r = check(signed(C1, k.privatePem, { groups: allGroups.filter((g) => g !== 'G2') }));
  assert.equal(r.pass, false);
  assert.match(r.reason, /groups missing: G2/);
  r = verifyResult(signed(C1, k.privatePem, { groups: allGroups.filter((g) => g !== 'G4'), release: 'no' }),
    { publicKey: k.publicPem, commit: C1, required: requiredGroups(groupsTsv, true), release: true });
  assert.equal(r.pass, false);
  assert.match(r.reason, /groups missing: G4/);
  assert.match(r.reason, /not a release run/);
});

test('the type marker keeps the result and the release envelope apart, both ways, under one key', () => {
  const key = createPrivateKey(k.privatePem);
  const env = JSON.parse(createEnvelope(Buffer.from(JSON.stringify({ schema: 1, kind: 'mac-app', channel: 'dev', version: '0.3.0', published: '2026-12-10T00:00:00Z' })), key, 'dev'));
  const payload = Buffer.from(env.payload, 'base64').toString();
  assert.throws(() => check(`${payload}\nsignature ${env.signature}\n`), /does not verify|not a gate result/);
  const asResult = signPayload(`${payload}\n`, k.privatePem);
  assert.throws(() => check(asResult), /not a gate result/);
  // a gate payload signed the way an envelope is, wrapped as one: the envelope reader refuses it
  const gatePayload = Buffer.from(payloadOf(record(C1)));
  assert.throws(() => createEnvelope(gatePayload, key, 'dev'), /not JSON/);
  const forged = JSON.stringify({ key: keyIdFor(k.publicPem, 'dev'), payload: gatePayload.toString('base64'), signature: sign(null, gatePayload, key).toString('base64') });
  assert.throws(() => verifyEnvelope(Buffer.from(forged), k.publicPem, {}), /not JSON/);
});

test('CLI: sign reads the key from stdin only and never overwrites; verify exits 1 with the reason', (t) => {
  const d = tempDir(t);
  writeFileSync(join(d, 'rec.txt'), record(C1, { rcs: { Q: '2' } }));
  writeFileSync(join(d, 'pub.pem'), k.publicPem);
  const cli = (args, input) => spawnSync(process.execPath, [join(gateDir, 'result.mjs'), ...args], { input, encoding: 'utf8' });
  let r = cli(['sign', join(d, 'rec.txt'), join(d, 'out.result')], k.privatePem);
  assert.equal(r.status, 0, r.stderr);
  r = cli(['sign', join(d, 'rec.txt'), join(d, 'out.result')], k.privatePem);
  assert.equal(r.status, 1, 'OUT exists');
  r = cli(['verify', '--public-key', join(d, 'pub.pem'), '--commit', C1, '--groups', join(gateDir, 'groups.tsv'), join(d, 'out.result')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /failed: Q\.x=2/);
  r = cli(['verify', '--public-key', join(d, 'pub.pem'), '--commit', C2, join(d, 'out.result')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not 2{40}/);
  assert.equal(cli(['sign', join(d, 'rec.txt')], k.privatePem).status, 2);
  assert.ok(existsSync(join(d, 'out.result')) && readFileSync(join(d, 'out.result'), 'utf8').startsWith(MARKER));
});

test('the pinned public key is the release signing key\'s (key id dev-1a312310322d2bf5, as the client pins it)', () => {
  const pem = readFileSync(join(gateDir, 'release-public.pem'), 'utf8');
  const client = readFileSync(join(gateDir, '..', '..', 'apps', 'client', 'src', 'main', 'channel.ts'), 'utf8');
  const pinned = client.match(/publicKeyPem: '([^']+)'/)[1].replace(/\\n/g, '\n');
  assert.equal(pem, pinned);
  const common = readFileSync(join(gateDir, '..', 'release', 'lib', 'common.sh'), 'utf8');
  assert.match(common, /^DEV_KEY_ID=dev-1a312310322d2bf5\b/m);
  assert.match(client, /keyId: 'dev-1a312310322d2bf5'/);
});
