// A remote host partition's proxy (main/host-proxy.ts): the mode saved for that host, and the tailnet mode a *.ts.net
// origin derives (fixed servers pointing at the embedded node's proxy; it is never one the user saves).
import assert from 'node:assert/strict';
import test from 'node:test';
import { HostPartitions, isTailnetOrigin } from '../src/main/host-proxy.ts';
import type { PartitionSession, ProxyConfig } from '../src/main/host-proxy.ts';

/** A partition's session as far as host-proxy uses it, recording what it was told. */
function partition() {
  const calls: string[] = [];
  const session: PartitionSession = {
    async setProxy(config) { calls.push(JSON.stringify(config)); },
    async closeAllConnections() { calls.push('close'); },
  };
  return { session, calls };
}

test('the saved mode is applied before a partition\'s first request and again after a change, which reopens its connections', async () => {
  const origin = 'https://office.example.com';
  let config: ProxyConfig = { mode: 'system' };
  const partitions = new HostPartitions(() => config);
  const { session, calls } = partition();
  await partitions.prepare(session, origin);
  await partitions.prepare(session, origin);
  assert.deepEqual(calls, ['{"mode":"system"}']);
  // 直连: the new mode, the open connections closed.
  config = { mode: 'direct' };
  await partitions.changed(session, origin);
  assert.deepEqual(calls.slice(1), ['{"mode":"direct"}', 'close']);
  await partitions.prepare(session, origin);
  assert.equal(calls.length, 3);
  // Back to the system proxy.
  config = { mode: 'system' };
  await partitions.changed(session, origin);
  assert.deepEqual(calls.slice(3), ['{"mode":"system"}', 'close']);
  // A partition never used before gets its mode with the change.
  const fresh = partition();
  await partitions.changed(fresh.session, origin);
  assert.deepEqual(fresh.calls, ['{"mode":"system"}', 'close']);
});

test('a derived tailnet config applies the same way: new fixed servers re-apply, unchanged ones do not', async () => {
  const origin = 'https://host.tail-net.ts.net';
  let addr = '127.0.0.1:52049';
  const partitions = new HostPartitions(() => ({ mode: 'fixed_servers', proxyRules: `http=${addr};https=${addr}` }));
  const { session, calls } = partition();
  await partitions.prepare(session, origin);
  // The node restarted: a new address re-applies and its connections reopen on it.
  addr = '127.0.0.1:53171';
  await partitions.changed(session, origin);
  assert.deepEqual(calls, [
    '{"mode":"fixed_servers","proxyRules":"http=127.0.0.1:52049;https=127.0.0.1:52049"}',
    '{"mode":"fixed_servers","proxyRules":"http=127.0.0.1:53171;https=127.0.0.1:53171"}',
    'close',
  ]);
  await partitions.prepare(session, origin);
  assert.equal(calls.length, 3);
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
