// carries: apps/client/src/main/local-terminals.ts, apps/client/src/main/local-workstation.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeTerminals, confirmLocalUpdate, runningTerminals } from '../src/main/local-terminals.ts';
import { refusedUpdate } from '../src/main/local-workstation.ts';
import type { AuthRequest } from '../src/main/remote-auth.ts';
import { AuthNetworkError } from '../src/main/remote-auth.ts';

type Call = Parameters<AuthRequest>[0];

/** A host answering the terminal routes: `running` terminals until a DELETE closes them. */
function host({ running = 0, count, close }: {
  running?: number;
  count?: () => { status: number; body: string };
  close?: () => { status: number; body: string };
} = {}) {
  const calls: Call[] = [];
  const request: AuthRequest = async call => {
    calls.push(call);
    if (call.method === 'GET') return count?.() ?? { status: 200, body: JSON.stringify({ running }) };
    assert.equal(call.method, 'DELETE');
    const answer = close?.() ?? { status: 200, body: JSON.stringify({ ok: true, closed: running }) };
    if (answer.status === 200) running = 0;
    return answer;
  };
  return { request, calls, running: () => running };
}

function dialogs(answer = true) {
  const asked: { message: string; detail: string; confirm: string }[] = [];
  return { asked, ask: async (prompt: (typeof asked)[number]) => { asked.push(prompt); return answer; } };
}

const bundleDetail = '更新期间本机会短暂中断，完成后页面自动刷新并显示结果。';

test('the terminal count and close requests carry the window login and check the answer', async () => {
  const fake = host({ running: 2 });
  assert.equal(await runningTerminals(fake.request), 2);
  await closeTerminals(fake.request);
  assert.deepEqual(fake.calls.map(({ method, credentials }) => [method, credentials]), [['GET', 'include'], ['DELETE', 'include']]);
  assert.ok(fake.calls[1].timeout > fake.calls[0].timeout);
  for (const answer of [{ status: 401, body: '{"error":"Login required."}' }, { status: 200, body: '{"running":-1}' },
    { status: 200, body: '{"running":"2"}' }, { status: 200, body: 'not json' }]) {
    await assert.rejects(runningTerminals(host({ count: () => answer }).request), /answered/);
  }
  await assert.rejects(closeTerminals(host({ close: () => ({ status: 409, body: '{"error":"busy"}' }) }).request), /answered 409/);
});

test('with no terminal running the update asks as before and closes nothing', async () => {
  const fake = host();
  const { asked, ask } = dialogs();
  assert.equal(await confirmLocalUpdate({ version: 'v0.4.0', signal: new AbortController().signal,
    request: fake.request, ask, warn: assert.fail }), true);
  assert.deepEqual(asked, [{ message: '更新本机到 v0.4.0？', detail: bundleDetail, confirm: '下载并更新' }]);
  assert.deepEqual(fake.calls.map(call => call.method), ['GET']);
});

test('running terminals: the page\'s question, and a confirmed update closes them first', async () => {
  const fake = host({ running: 3 });
  const { asked, ask } = dialogs();
  assert.equal(await confirmLocalUpdate({ version: 'v0.4.0', signal: new AbortController().signal,
    request: fake.request, ask, warn: assert.fail }), true);
  assert.deepEqual(asked, [{ message: '有 3 个终端在运行，更新会关闭它们。', detail: `更新本机到 v0.4.0。${bundleDetail}`,
    confirm: '关闭终端并更新' }]);
  assert.deepEqual(fake.calls.map(call => call.method), ['GET', 'DELETE']);
  assert.equal(fake.running(), 0);
});

test('cancelling, or an aborted update, leaves the terminals running', async () => {
  const declined = host({ running: 1 });
  assert.equal(await confirmLocalUpdate({ version: 'v0.4.0', signal: new AbortController().signal,
    request: declined.request, ask: dialogs(false).ask, warn: assert.fail }), false);
  assert.deepEqual(declined.calls.map(call => call.method), ['GET']);
  assert.equal(declined.running(), 1);

  const controller = new AbortController();
  const aborted = host({ running: 1 });
  assert.equal(await confirmLocalUpdate({ version: 'v0.4.0', signal: controller.signal, request: aborted.request,
    ask: async () => { controller.abort(); return true; }, warn: assert.fail }), false);
  assert.equal(aborted.running(), 1);
});

test('when the count cannot be read the update asks as before; a failed close still goes on', async () => {
  for (const count of [() => { throw new AuthNetworkError('timeout'); }, () => ({ status: 401, body: '{}' })]) {
    const warnings: string[] = [];
    const { asked, ask } = dialogs();
    assert.equal(await confirmLocalUpdate({ version: 'v0.4.0', signal: new AbortController().signal,
      request: host({ running: 2, count }).request, ask, warn: message => warnings.push(message) }), true);
    assert.deepEqual(asked.map(prompt => prompt.message), ['更新本机到 v0.4.0？']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Cannot count the local host's terminals/);
  }
  const warnings: string[] = [];
  const failing = host({ running: 2, close: () => ({ status: 409, body: '{}' }) });
  assert.equal(await confirmLocalUpdate({ version: 'v0.4.0', signal: new AbortController().signal,
    request: failing.request, ask: dialogs().ask, warn: message => warnings.push(message) }), true);
  assert.deepEqual(failing.calls.map(call => call.method), ['GET', 'DELETE']);
  assert.match(warnings.join('\n'), /Cannot close the local host's terminals: .*409/);
});

test('an update the host declined says why, never 「本机版本未变更」, and never forwards the reason text', () => {
  const fallback = '本机未更新，请稍后重试。';
  assert.deepEqual(refusedUpdate('maintenance-busy', fallback),
    { status: 'failed', message: '本机未更新：主机正忙（有终端或会话在运行，或正在安装）。请关闭终端或等它们结束后重试。' });
  assert.deepEqual(refusedUpdate('maintenance-busy', fallback, 'terminals,session:s-1:turn'),
    { status: 'failed', message: '本机未更新：主机正忙：终端在运行、会话 s-1（本轮运行中）。请等它们结束后重试；「调试」面板里可以看到它们现在的状态。' });
  assert.match(refusedUpdate('daemon-busy', fallback).message, /pf 还有任务在运行/);
  assert.match(refusedUpdate('archive-download-failed', fallback).message, /无法下载或验证更新/);
  assert.match(refusedUpdate('operation-in-progress', fallback).message, /另一次更新/);
  assert.deepEqual(refusedUpdate('version-not-newer', fallback), { status: 'unchanged', message: '本机已是最新版本。' });
  for (const reason of [undefined, null, 'private diagnostic secret', 'constructor', 'toString', 42]) {
    assert.deepEqual(refusedUpdate(reason, fallback), { status: 'failed', message: fallback });
  }
});
