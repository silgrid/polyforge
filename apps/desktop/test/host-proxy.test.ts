// A remote host partition's proxy (main/host-proxy.ts): the mode saved for that host; isTailnetOrigin tells a
// tailnet origin from a directly reachable one.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HostPartitions, isTailnetOrigin } from '../src/main/host-proxy.ts';
import type { PartitionSession, ProxyMode } from '../src/main/host-proxy.ts';

/** A partition's session as far as host-proxy uses it, recording what it was told. */
function partition() {
  const calls: string[] = [];
  const session: PartitionSession = {
    async setProxy(config) { calls.push(config.mode); },
    setCertificateVerifyProc(proc) { calls.push(`verify:${proc !== null}`); },
    async closeAllConnections() { calls.push('close'); },
  };
  return { session, calls };
}

test('the saved mode is applied before a partition\'s first request and again after a change, which reopens its connections', async () => {
  const origin = 'https://office.example.com';
  let config: ProxyMode = 'system';
  const partitions = new HostPartitions(() => config);
  const { session, calls } = partition();
  await partitions.prepare(session, origin);
  await partitions.prepare(session, origin);
  assert.deepEqual(calls, ['verify:true', 'system']);
  // 直连: the new mode, the open connections closed.
  config = 'direct';
  await partitions.changed(session, origin);
  assert.deepEqual(calls.slice(2), ['direct', 'close']);
  await partitions.prepare(session, origin);
  assert.equal(calls.length, 4);
  // Back to the system proxy.
  config = 'system';
  await partitions.changed(session, origin);
  assert.deepEqual(calls.slice(4), ['system', 'close']);
  // A partition never used before gets its mode with the change; its verify proc waits for its own first use.
  const fresh = partition();
  await partitions.changed(fresh.session, origin);
  assert.deepEqual(fresh.calls, ['verify:true', 'system', 'close']);
});

test('a partition pinned to a certificate installs its verify proc once; a later pin never rewrites it', async () => {
  const partitions = new HostPartitions(() => 'system');
  const { session, calls } = partition();
  await partitions.prepare(session, 'https://box.example.com', 'fixture-pinned-cert');
  await partitions.prepare(session, 'https://box.example.com', 'another-cert');
  assert.deepEqual(calls, ['verify:true', 'system']);
});

test('an origin is tailnet only as https on a *.ts.net host', () => {
  assert.equal(isTailnetOrigin('https://host.tailnet.ts.net'), true);
  assert.equal(isTailnetOrigin('https://preview.tailnet.ts.net:8443'), true);
  assert.equal(isTailnetOrigin('http://host.tailnet.ts.net'), false, 'plain http is not the tailnet host');
  assert.equal(isTailnetOrigin('https://office.example.com'), false);
  assert.equal(isTailnetOrigin('https://ts.net'), false, 'the bare suffix is not a host under it');
  assert.equal(isTailnetOrigin('https://not-ts.net.example.com'), false);
  assert.equal(isTailnetOrigin('office.example.com'), false, 'not an origin at all');
});
