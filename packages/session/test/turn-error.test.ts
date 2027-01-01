// carries: packages/session/src/adapters/pi.ts, packages/session/src/adapters/acp.ts, packages/session/src/adapters/claude.ts, packages/session/src/adapters/codex.ts, packages/session/src/adapters/types.ts
// carries: packages/session/src/store.ts, packages/session/src/host*.ts, packages/session/src/adapters/fixtures/*, packages/contract/src/wire/client/wire.ts
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { agentEvent, historyNotice, type Harness } from '@polyforge/contract';
import { createAcpAdapter } from '../src/adapters/acp.ts';
import { createClaudeAdapter } from '../src/adapters/claude.ts';
import { createCodexAdapter } from '../src/adapters/codex.ts';
import { createPiAdapter } from '../src/adapters/pi.ts';
import type { Adapter } from '../src/adapters/types.ts';
import { SessionHost } from '../src/host.ts';
import { SessionStore } from '../src/store.ts';

const options = { timeout: 60_000 };
const adapters: Record<Harness, (binary: string) => Adapter> = {
  pi: binary => createPiAdapter(() => binary),
  claude: binary => createClaudeAdapter(() => binary, '/nonexistent-test-state'),
  antigravity: binary => createAcpAdapter(() => binary),
  codex: binary => createCodexAdapter(() => binary, '/nonexistent-test-state', () => true),
};
const fixtures: Record<Harness, string> = { pi: 'pi.mjs', claude: 'claude.mjs', antigravity: 'acp.mjs', codex: 'codex.mjs' };

async function session(t: TestContext, harness: Harness) {
  const dir = await mkdtemp(join(tmpdir(), 'turn-error-'));
  const cwd = join(dir, 'work');
  const binary = join(dir, 'harness.mjs');
  await mkdir(cwd);
  await copyFile(new URL(`../src/adapters/fixtures/${fixtures[harness]}`, import.meta.url), binary);
  await chmod(binary, 0o700);
  const env = { HOME: join(dir, 'home'), POLYFORGE_DATA_DIR: join(dir, 'pf data'), PF_STATION_CLAUDE_FIXTURE_LOG: join(dir, 'claude.jsonl') };
  const previous = Object.keys(env).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  const state = join(dir, 'state');
  const store = new SessionStore(state);
  const { id } = store.create(harness, cwd);
  const host = new SessionHost(store, store.sessions.get(id)!, adapters[harness](binary), cwd);
  t.after(async () => {
    await host.close();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const events: Record<string, unknown>[] = [];
  host.subscribe(event => events.push(event), false);
  const until = async (type: string, from = 0) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const found = events.slice(from).find(event => event.type === type);
      if (found) return found;
      if (Date.now() > deadline) assert.fail(`no ${type}: ${events.map(event => event.type).join(', ')}`);
      await pause(5);
    }
  };
  const turn = async (text: string, stopAt?: string) => {
    const from = events.length;
    host.prompt(text);
    if (stopAt) {
      await until(stopAt, from);
      await host.abort();
    }
    await until('agent_settled', from);
    while (host.status().running) await pause(5);
    return events.slice(from);
  };
  const read = () => {
    const { messages, entryIds } = new SessionStore(state).history(id, 200);
    const rows = messages as Record<string, unknown>[];
    return { rows, errors: rows.flatMap((row, at) => row.role === 'notice' ? [historyNotice(row, entryIds[at]!)] : []) };
  };
  return { turn, read };
}

const errorsOf = (events: Record<string, unknown>[]) => events.filter(event => event.type === 'prompt_error');
const failing = (scenario: { error: string; retries?: number; end?: string; text?: string; later?: string }) => `model error ${JSON.stringify(scenario)}`;
const unavailable = '503: {"message":"Service temporarily unavailable","type":"api_error"}';

test('a Pi turn that keeps failing leaves one row at its end with the reason, the retries and the error as written; prompt_error still comes', options, async t => {
  const h = await session(t, 'pi');
  const events = await h.turn(failing({ error: unavailable, retries: 3 }));
  assert.deepEqual(errorsOf(events), [{ type: 'prompt_error', errorMessage: unavailable, recorded: true }]);
  assert.deepEqual(agentEvent(errorsOf(events)[0], 'session'), { type: 'notice', text: unavailable, recorded: true });
  const { rows, errors } = h.read();
  assert.deepEqual(rows.map(row => row.role), ['user', 'notice']);
  assert.equal(errors.length, 1);
  const { entryId, timestamp, ...row } = errors[0]!;
  assert.deepEqual(row, { source: 'error', text: `模型服务暂时不可用，也可能是账号限流，网关没有说明，已重试 3 次\n${unavailable}` });
  assert.ok(entryId && timestamp);
  await h.turn(failing({ error: unavailable, retries: 2, end: 'recover' }));
  await h.turn(failing({ error: '401: {"message":"Invalid API key"}' }));
  assert.deepEqual(h.read().errors.map(error => error?.text), [row.text, '登录失效或没有权限\n401: {"message":"Invalid API key"}']);
});

test('a Pi turn that failed after some words keeps them and the row after them', options, async t => {
  const h = await session(t, 'pi');
  await h.turn(failing({ error: unavailable, text: '写到一半' }));
  assert.deepEqual(h.read().rows.map(row => row.role), ['user', 'assistant', 'notice']);
});

test('an error row counts the retries of its own call only: none of the turn before, none of a call that recovered', options, async t => {
  const h = await session(t, 'pi');
  const refused = '401: {"message":"Invalid API key"}';
  await h.turn(failing({ error: unavailable, retries: 3 }));
  await h.turn(failing({ error: refused }));
  await h.turn(failing({ error: unavailable, retries: 2, end: 'recover', later: refused }));
  assert.deepEqual(h.read().errors.map(error => error?.text.split('\n')[0]),
    ['模型服务暂时不可用，也可能是账号限流，网关没有说明，已重试 3 次', '登录失效或没有权限', '登录失效或没有权限']);
});

test('each kind of error has its own words; a status code counts only at the start or in brackets', options, async t => {
  const h = await session(t, 'pi');
  const cases: [string, string][] = [
    ['429: {"message":"Upstream rate limit exceeded, please retry later","type":"rate_limit_error"}', '模型限流了'],
    ['OpenAI API error (429): {"message":"slow down"}', '模型限流了'],
    ['503 {"message":"no upstream"}', '模型服务暂时不可用，也可能是账号限流，网关没有说明'],
    ['Rate limit reached for this account', '模型限流了'],
    ['429: {"message":"You exceeded your current quota","code":"insufficient_quota"}', '账号额度或余额不足'],
    ['402: {"message":"Payment required"}', '账号额度或余额不足'],
    ['403: {"message":"账号余额不足"}', '账号额度或余额不足'],
    ['OpenAI API error (502): {"message":"Upstream request failed"}', '模型服务暂时不可用，也可能是账号限流，网关没有说明'],
    ['504: gateway timeout', '模型服务暂时不可用，也可能是账号限流，网关没有说明'],
    ['403: {"message":"forbidden"}', '登录失效或没有权限'],
    ['400: {"message":"context too long"}', '模型不接受这次请求'],
    ['Stream ended without finish_reason', '模型出错，这一轮没有完成'],
    ['read 503 bytes, then the stream ended', '模型出错，这一轮没有完成'],
  ];
  for (const [error] of cases) await h.turn(failing({ error }));
  assert.deepEqual(h.read().errors.map(error => error?.text), cases.map(([error, words]) => `${words}\n${error}`));
});

test('a Pi turn leaves no error row when a retry answers, or when it is stopped while answering or while waiting to retry', options, async t => {
  const h = await session(t, 'pi');
  const recovered = await h.turn(failing({ error: unavailable, retries: 2, end: 'recover' }));
  const answering = await h.turn(failing({ error: unavailable, retries: 1, end: 'answering' }), 'message_update');
  const waiting = await h.turn(failing({ error: unavailable, end: 'wait' }), 'auto_retry_start');
  for (const events of [recovered, answering, waiting]) assert.deepEqual(errorsOf(events), []);
  assert.deepEqual([answering, waiting].map(events => events.find(event => event.type === 'agent_settled')?.aborted), [true, true]);
  assert.deepEqual(h.read().rows.map(row => row.role), ['user', 'assistant', 'user', 'assistant', 'user']);
});

test('an Antigravity turn that fails leaves the row, a stopped one does not, even when its answer to the stop is an error', options, async t => {
  const h = await session(t, 'antigravity');
  const errored = await h.turn('prompt-error');
  assert.deepEqual(errorsOf(errored).map(event => event.recorded), [true]);
  await h.turn('refusal');
  await h.turn('cancel', 'agent_start');
  await h.turn('cancel-error', 'agent_start');
  const { rows, errors } = h.read();
  assert.deepEqual(errors.map(error => [error?.source, error?.text]), [
    ['error', '模型出错，这一轮没有完成\nACP session/prompt failed (-32000): fixture prompt failed'],
    ['error', '模型出错，这一轮没有完成\nACP stopReason=refusal'],
  ]);
  assert.deepEqual(rows.filter(row => row.role !== 'assistant').map(row => row.role), ['user', 'notice', 'user', 'notice', 'user', 'user']);
});

test('a Codex turn that fails keeps its words and leaves one row with the reason; a stopped one leaves none', options, async t => {
  const h = await session(t, 'codex');
  const said = { note: 'item/agentMessage/delta', params: { itemId: 'm', delta: '写到一半' } };
  const error = { message: 'no upstream', codexErrorInfo: 'serverOverloaded', additionalDetails: null };
  const retry = { note: 'error', params: { willRetry: true, error: { ...error, message: 'Reconnecting... 1/5' } } };
  const failed = await h.turn(JSON.stringify([retry, said, { end: 'failed', error }]));
  assert.deepEqual(errorsOf(failed), [{ type: 'prompt_error', errorMessage: '503: no upstream', recorded: true }]);
  assert.deepEqual(errorsOf(await h.turn(JSON.stringify([said, { wait: 60_000 }]), 'message_update')), []);
  const { rows, errors } = h.read();
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'notice', 'user', 'assistant']);
  assert.deepEqual(errors.map(row => row?.text), ['模型服务暂时不可用，也可能是账号限流，网关没有说明，已重试 1 次\n503: no upstream']);
});

test('Pi, Claude and Codex report a retry to the page the same way: which one, of how many', options, async t => {
  const retries = (events: Record<string, unknown>[]) => events.map(event => agentEvent(event, 'session'))
    .filter(event => event?.type === 'retry' || event?.type === 'retry-end');
  const pi = await session(t, 'pi');
  assert.deepEqual(retries(await pi.turn(failing({ error: unavailable, retries: 2, end: 'recover' }))),
    [{ type: 'retry', attempt: 1, maxAttempts: 3 }, { type: 'retry', attempt: 2, maxAttempts: 3 }, { type: 'retry-end' }]);
  const claude = await session(t, 'claude');
  assert.deepEqual(retries(await claude.turn('retried')), [{ type: 'retry', attempt: 1, maxAttempts: 10 }, { type: 'retry', attempt: 2, maxAttempts: 10 }]);
  const codex = await session(t, 'codex');
  const attempt = (message: string) => ({ note: 'error', params: { willRetry: true, error: { message, codexErrorInfo: 'other', additionalDetails: null } } });
  assert.deepEqual(retries(await codex.turn(JSON.stringify([attempt('Reconnecting... 1/5'), attempt('Reconnecting... 2/5')]))),
    [{ type: 'retry', attempt: 1, maxAttempts: 5 }, { type: 'retry', attempt: 2, maxAttempts: 5 }]);
});
