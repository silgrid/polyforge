// The ACP JSON-RPC frames: classification, chunked and batched lines, pending calls bounded by time, abort and exit.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachAcp, decodeAcp } from '../../src/frame/index.ts';
import type { AcpMessage } from '../../src/frame/index.ts';
import { node, until } from './helpers.ts';

const T = { timeout: 30_000 };
const line = (value: unknown) => JSON.stringify(value);

test('decodeAcp classifies requests, notifications and responses and refuses malformed shapes', T, () => {
  assert.deepEqual(decodeAcp(line({ jsonrpc: '2.0', id: 'r1', method: 'initialize', params: { protocolVersion: 1 } })),
    { kind: 'request', id: 'r1', method: 'initialize', params: { protocolVersion: 1 } });
  assert.deepEqual(decodeAcp(line({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } })),
    { kind: 'notification', method: 'session/cancel', params: { sessionId: 's' } });
  assert.deepEqual(decodeAcp(line({ jsonrpc: '2.0', id: 7, result: { stopReason: 'end_turn' } })),
    { kind: 'response', id: 7, result: { stopReason: 'end_turn' } });
  assert.deepEqual(decodeAcp(line({ id: 'e', error: { code: -32601, message: 'missing' } })),
    { kind: 'response', id: 'e', error: { code: -32601, message: 'missing' } });
  for (const bad of ['not json', '[]', 'null', line({ jsonrpc: '1.0', method: 'x' }),
    line({ id: null, method: 'x' }), line({ id: 'a', method: '' }), line({ id: 'a', method: 'x', params: 3 }),
    line({ id: 'a' }), line({ id: 'a', result: 1, error: { code: 1, message: 'both' } }),
    line({ id: 'a', error: { code: 'x', message: 'bad' } })]) {
    assert.equal(decodeAcp(bad), null, bad);
  }
});

test('a request correlates one response across chunked and same-batch records', T, async t => {
  const child = node(t, `
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(end + 1)) {
        const request = JSON.parse(buffer.slice(0, end));
        const first = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: 1 } }) + '\\n';
        const second = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: 2 } }) + '\\n';
        const response = JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }) + '\\n';
        process.stdout.write(first);
        setTimeout(() => process.stdout.write(second), 5);
        setTimeout(() => {
          const half = Math.floor(response.length / 2);
          process.stdout.write(response.slice(0, half));
          setTimeout(() => process.stdout.write(response.slice(half)), 5);
        }, 10);
      }
    });`);
  const seen: AcpMessage[] = [];
  const acp = attachAcp(child, message => seen.push(message));
  const call = acp.request('session/prompt', { prompt: 'go' }, { timeoutMs: 5000 });
  await call.written;
  const response = await call.response;
  assert.deepEqual(response, { kind: 'response', id: expectStringId(seen), result: { ok: true } });
  assert.equal(acp.pendingCount(), 0);
  assert.deepEqual(seen.filter(message => message.kind === 'notification').map(message => message.params), [{ update: 1 }, { update: 2 }]);
  function expectStringId(messages: AcpMessage[]) {
    const responseMessage = messages.find(message => message.kind === 'response');
    assert.ok(responseMessage && responseMessage.kind === 'response');
    return responseMessage.id;
  }
});

test('a timed-out or aborted request settles once and its late response reaches no callback', T, async t => {
  const child = node(t, `
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(end + 1)) {
        const request = JSON.parse(buffer.slice(0, end));
        const delay = request.method === 'slow' ? 300 : 0;
        setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { method: request.method } }) + '\\n'), delay);
      }
    });`);
  const seen: AcpMessage[] = [];
  const acp = attachAcp(child, message => seen.push(message));
  let settled = 0;
  const slow = acp.request('slow', {}, { timeoutMs: 50 });
  void slow.response.then(() => { settled++; }, () => { settled++; });
  await assert.rejects(slow.response, { message: 'runtime: ACP request slow timed out' });
  await until('a late response arrived', () => seen.some(message => message.kind === 'response' && isError(message) === false));
  assert.equal(acp.pendingCount(), 0);
  assert.equal(settled, 1);
  const controller = new AbortController();
  const canceled = acp.request('slow', {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(canceled.response, { message: 'runtime: ACP request slow canceled' });
  assert.equal(acp.pendingCount(), 0);
  const fast = await acp.request('fast', {}, { timeoutMs: 2000 }).response;
  assert.deepEqual(fast.result, { method: 'fast' });
  function isError(message: AcpMessage) { return message.kind === 'response' && message.error !== undefined; }
});

test('process exit rejects every pending call and pendingCount clears', T, async t => {
  const child = node(t, `process.stdin.once('data', () => process.exit(4));`);
  const acp = attachAcp(child, () => {});
  const call = acp.request('session/prompt', { prompt: 'never answered' }, { timeoutMs: 5000 });
  await assert.rejects(call.response, { message: 'runtime: harness exited before answering ACP request' });
  assert.equal(acp.pendingCount(), 0);
  assert.equal((await acp.exited).code, 4);
});

test('invalid lines are skipped while later records still reach the sink and response', T, async t => {
  const child = node(t, `
    process.stdin.once('data', line => {
      const request = JSON.parse(line);
      process.stdout.write('not json\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '9.9', method: 'bad' }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { alive: true } }) + '\\n');
    });`);
  const seen: AcpMessage[] = [];
  const acp = attachAcp(child, message => seen.push(message));
  const response = await acp.request('initialize', {}, { timeoutMs: 5000 }).response;
  assert.deepEqual(response.result, { alive: true });
  assert.equal(seen.length, 1);
});
