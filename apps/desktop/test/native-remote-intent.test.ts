import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NativeRemote } from '../src/main/native-remote.ts';
import type { NativeDeps, NativeIntent } from '../src/shared/native-remote.ts';
const source = { type: 'channel', sha256: 'a'.repeat(64) } as const;
const intent: NativeIntent = { op: { id: 'op_saved', kind: 'install', to: '0.3.0-rc.5', client: 'desktop',
  address: '192.0.2.10:8443', port: 8443, aihubPort: 8420, releaseDir: '/opt/polyforge/releases/0.3.0-rc.5', releaseSource: source } };
function fixture(overrides: { progress?: Awaited<ReturnType<NativeDeps['poll']>>; artifacts?: { state: boolean; events: boolean; archive: boolean } } = {}) {
  let saved: NativeIntent | null = structuredClone(intent);
  let cleared = 0;
  const deps = {
    newId: () => 'op_new', exec: async () => ({ code: 1, stdout: '', stderr: '' }),
    readIntent: async () => saved, writeIntent: async (next: NativeIntent) => { saved = structuredClone(next); },
    clearIntent: async () => { saved = null; cleared++; },
    hostArtifacts: async () => overrides.artifacts ?? { state: false, events: false, archive: false },
    poll: async () => overrides.progress ?? { status: 'waiting' as const, events: [] },
    activeOp: async () => null, start: async () => {},
  } as unknown as NativeDeps;
  return { deps, get intent() { return saved; }, get cleared() { return cleared; }, set intent(next: NativeIntent | null) { saved = next; } };
}
test('a terminal poll clears the saved intent but still returns that terminal result once', async () => {
  const f = fixture({ progress: { status: 'committed', events: [{ step: 'commit', ev: 'committed' }] } });
  const flow = new NativeRemote(f.deps);
  assert.equal((await flow.poll())?.status, 'committed'); assert.equal(f.intent, null); assert.equal(f.cleared, 1);
  assert.equal(await flow.poll(), null);
});
test('a committed readdress keeps its intent until the caller applies it, and only then clears', async () => {
  const f = fixture();
  const readdress: NativeIntent = { op: { id: 'op_saved', kind: 'readdress', from: '0.3.0-rc.5', address: 'box.example',
    client: 'desktop', releaseDir: '/opt/polyforge/releases/0.3.0-rc.5', releaseSource: source } };
  f.intent = readdress;
  f.deps.poll = async () => ({ status: 'committed' as const, events: [{ step: 'commit', ev: 'committed' }] });
  const flow = new NativeRemote(f.deps);
  // Neither a failed apply nor a repeated poll drops the intent: the committed readdress stays available to retry.
  for (let n = 0; n < 2; n++) {
    const progress = await flow.poll();
    assert.equal(progress?.status, 'committed');
    assert.equal(progress?.readdress, true);
    assert.equal(f.cleared, 0);
    assert.deepEqual(f.intent, readdress);
  }
  await flow.clearIntent();
  assert.equal(f.cleared, 1);
  assert.equal(f.intent, null);
});
test('a waiting intent with no host records expires after the savedAt grace and is cleared', async () => {
  const f = fixture(); f.intent = { ...intent, savedAt: '2026-12-15T10:00:00Z' };
  assert.deepEqual(await new NativeRemote(f.deps).poll(), { status: 'expired', events: [] });
  assert.equal(f.intent, null); assert.equal(f.cleared, 1);
  const recent = fixture(); recent.intent = { ...intent, savedAt: new Date().toISOString() };
  assert.equal((await new NativeRemote(recent.deps).poll())?.status, 'waiting'); assert.equal(recent.cleared, 0);
  const kept = fixture({ artifacts: { state: true, events: false, archive: false } });
  kept.intent = { ...intent, savedAt: '2026-12-15T10:00:00Z' };
  assert.equal((await new NativeRemote(kept.deps).poll())?.status, 'waiting'); assert.equal(kept.cleared, 0);
});
test('a waiting intent with only its event log left expires and clears so a new start is allowed', async () => {
  const f = fixture({ artifacts: { state: false, events: true, archive: false } });
  f.intent = { ...intent, savedAt: '2026-12-15T10:00:00Z' };
  const flow = new NativeRemote(f.deps);
  assert.deepEqual(await flow.poll(), { status: 'expired', events: [] });
  assert.equal(f.intent, null); assert.equal(f.cleared, 1);
  const start = fixture({ artifacts: { state: false, events: true, archive: false } });
  start.intent = { ...intent, savedAt: '2026-12-15T10:00:00Z' };
  await assert.rejects(new NativeRemote(start.deps).start({ kind: 'install', version: '0.3.0-rc.5', address: '192.0.2.10' }),
    (error: Error) => !error.message.includes('上一次操作尚未结束'));
  assert.equal(start.intent, null); assert.equal(start.cleared, 1);
});
test('abandon clears the saved intent so the next poll sees no own operation', async () => {
  const f = fixture(); const flow = new NativeRemote(f.deps);
  await flow.abandon();
  assert.equal(f.intent, null); assert.equal(f.cleared, 1); assert.equal(await flow.poll(), null);
});
test('requireIdle clears a terminal or expired intent before a new launch', async () => {
  const f = fixture({ progress: { status: 'committed', events: [] } });
  await new NativeRemote(f.deps).uninstall('0.3.0-rc.5', async () => { throw new Error('must not reach confirmation'); }).catch(() => {});
  assert.equal(f.cleared, 1);
  const expired = fixture(); expired.intent = { ...intent, savedAt: '2026-12-15T10:00:00Z' };
  await new NativeRemote(expired.deps).uninstall('0.3.0-rc.5', async () => { throw new Error('must not reach confirmation'); }).catch(() => {});
  assert.equal(expired.cleared, 1);
});
