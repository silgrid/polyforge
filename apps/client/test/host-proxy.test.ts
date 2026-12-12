// A remote host partition's proxy mode (main/host-proxy.ts), as saved for that host.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HostPartitions } from '../src/main/host-proxy.ts';
import type { PartitionSession, ProxyMode } from '../src/main/host-proxy.ts';

/** A partition's session as far as host-proxy uses it, recording what it was told. */
function partition() {
  const calls: string[] = [];
  const session: PartitionSession = {
    async setProxy(config) { calls.push(`proxy ${config.mode}`); },
    async closeAllConnections() { calls.push('close'); },
  };
  return { session, calls };
}

test('the proxy mode is applied before a partition\'s first request and again after a change, which reopens its connections', async () => {
  const origin = 'https://office.example.com';
  let mode: ProxyMode = 'system';
  const partitions = new HostPartitions(() => mode);
  const { session, calls } = partition();
  await partitions.prepare(session, origin);
  await partitions.prepare(session, origin);
  assert.deepEqual(calls, ['proxy system']);
  // 直连: the new mode, the open connections closed.
  mode = 'direct';
  await partitions.changed(session, origin);
  assert.deepEqual(calls.slice(1), ['proxy direct', 'close']);
  await partitions.prepare(session, origin);
  assert.equal(calls.length, 3);
  // Back to the system proxy.
  mode = 'system';
  await partitions.changed(session, origin);
  assert.deepEqual(calls.slice(3), ['proxy system', 'close']);
  // A partition never used before gets its mode with the change.
  const fresh = partition();
  await partitions.changed(fresh.session, origin);
  assert.deepEqual(fresh.calls, ['proxy system', 'close']);
});
