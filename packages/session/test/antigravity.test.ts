// Internal Antigravity policy, task stream-json and registration tests: controlled fixtures only, no real agy/account.
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { candidateHarnesses, harnessFacts, isCandidateHarness } from '@polyforge/contract';
import { TokenRegistry } from '@polyforge/identity';
import { createAcpAdapter } from '../src/adapters/acp.ts';
import { normalize, presets } from '../src/access/index.ts';
import {
  agyPermission, agySessionRefusal, agyStepRefusal, agyToolClass, antigravityPolicy,
} from '../src/access/antigravity.ts';
import {
  antigravityFacts, antigravityDefaultMode, createAntigravityAdapter, createAntigravityRegistration,
} from '../src/harness/antigravity.ts';
import { AgyTaskParser } from '../src/parse/agy-task.ts';
import { StreamParser, supportsUsage } from '../src/parse/usage.ts';
import { ContextReader } from '../src/sessionjsonl/contextusage.ts';
import { ExecRunner, Manager, Store, type RunSpec } from '../src/task/index.ts';
import { draftChat } from '../src/draft-chat.ts';
import { parseCandidate } from '../src/harness/index.ts';


const T = { timeout: 30_000 };
const fixture = new URL('../src/adapters/fixtures/acp.mjs', import.meta.url);

async function tmp(t: TestContext, prefix = 'pf-agy-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function fakeAgy(t: TestContext, body: string): Promise<string> {
  const dir = await tmp(t, 'pf-agy-bin-');
  const bin = join(dir, 'agy');
  await writeFile(bin, '#!/bin/sh\n' + body, { mode: 0o755 });
  return bin;
}

function spec(workDir: string, maxTokens = 1000, extra: Partial<RunSpec> = {}): RunSpec {
  return {
    candidate: { harness: 'antigravity' as never, model: 'gemini-test', effort: '' }, prompt: 'hello', maxTokens,
    taskID: 'task_0123456789abcdef', workItem: '', attempt: 1, workDir, scratchTaskDir: '', scratchRawDir: '',
    limits: {}, ...extra,
  };
}

function agyRunner(bin: string, facts = { ...harnessFacts, antigravity: antigravityFacts }): ExecRunner {
  return new ExecRunner({
    piBin: '', claudeConfigDir: '', piAgentDir: '', daemonID: 'd', socketPath: '', hub: 'default', agyBin: () => bin,
    facts: facts as never, tokens: new TokenRegistry(),
    baseEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/h' }),
  });
}

test('internal registration is not in the public candidate list; facts/command/policy/default mode are injected', async t => {
  assert.deepEqual([...candidateHarnesses], ['pi', 'claude']);
  assert.equal(isCandidateHarness('antigravity'), false);
  assert.equal(Object.hasOwn(harnessFacts, 'antigravity'), false);
  assert.equal(antigravityFacts.command, 'agy');
  assert.equal(antigravityFacts.uses.draft, false);
  assert.equal(antigravityFacts.uses.task, false, '0c task gap stays closed by default');
  assert.equal(antigravityDefaultMode, 'default');
  const reg = createAntigravityRegistration(() => '/fake/agy');
  assert.equal(reg.id, 'antigravity');
  assert.deepEqual(reg.args, ['acp']);
  assert.equal(reg.policy, antigravityPolicy);
  assert.equal(reg.adapter.available ? await reg.adapter.available() : false, true);
});

test('access policy: network off refused for session and default Step; explicit open Step allowed; actions by command/path', () => {
  assert.match(agySessionRefusal(normalize({ network: 'off' })) ?? '', /network: off/);
  assert.equal(agySessionRefusal(presets.guard), undefined);
  assert.equal(agySessionRefusal(presets['allow-all']), undefined);
  assert.match(agyStepRefusal(undefined) ?? '', /network: off/);
  assert.match(agyStepRefusal({}) ?? '', /network: off/);
  assert.match(agyStepRefusal({ network: 'off' }) ?? '', /network: off/);
  assert.equal(agyStepRefusal({ network: 'open' }), undefined);

  const ctx = (access: Parameters<typeof agyPermission>[0]['access'], toolCall: Record<string, unknown>, extra = {}) => ({
    access, cwd: '/work/proj', toolCall, options: [], unattended: false, ...extra,
  });
  const guard = presets.guard;
  assert.equal(agyToolClass({ kind: 'execute' }), 'execute');
  // read never asks
  assert.equal(agyPermission(ctx(normalize({ autonomy: 'ask' }), { kind: 'read', rawInput: { path: '/outside' } })), 'allow');
  // full is not blanket allow: workspace out-of-root write denied, read-only denied, deny/confirm by matchCommand
  assert.equal(agyPermission(ctx(guard, { kind: 'edit', rawInput: { path: '../outside.ts' } })), 'deny');
  assert.equal(agyPermission(ctx(guard, { kind: 'edit', rawInput: { path: 'src/a.ts' } })), 'allow');
  assert.equal(agyPermission(ctx(normalize({ files: 'read-only' }), { kind: 'write', rawInput: { path: 'a.ts' } })), 'deny');
  assert.equal(agyPermission(ctx(guard, { kind: 'execute', rawInput: { command: 'git push origin main' } })), 'confirm');
  assert.equal(agyPermission(ctx(normalize({ deny: ['push'] }), { kind: 'execute', rawInput: { command: 'cd app && git push' } })), 'deny');
  // edits/ask ask before commands; unattended cannot approve and unknown requests deny
  assert.equal(agyPermission(ctx(normalize({ autonomy: 'edits' }), { kind: 'execute', rawInput: { command: 'make' } })), 'confirm');
  assert.equal(agyPermission(ctx(normalize({ autonomy: 'edits' }), { kind: 'execute', rawInput: { command: 'make' } }, { unattended: true })), 'deny');
  assert.equal(agyPermission(ctx(guard, { kind: 'mystery' }, { unattended: true })), 'deny');
  assert.equal(agyPermission(ctx(guard, { kind: 'search_web' }, { access: normalize({ network: 'off' }) })), 'deny');
  // explicit open Step: files/deny enforced, confirm joins deny, no human approval
  const step = { kind: 'step' as const, step: { network: 'open' as const, files: 'workspace' as const, deny: ['push' as const] }, cwd: '/caps', unattended: true };
  assert.equal(agyPermission({ ...ctx(guard, { kind: 'execute', rawInput: { command: 'git push' } }), ...step }), 'deny');
  assert.equal(agyPermission({ ...ctx(guard, { kind: 'edit', rawInput: { path: '/escape' } }), ...step }), 'deny');
  assert.equal(agyPermission({ ...ctx(guard, { kind: 'execute', rawInput: { command: 'pf step' } }), ...step }), 'allow');
});

test('ACP adapter enforces policy at start and permission request: off refused even on resume; explicit open Step runs', async t => {
  const root = await tmp(t);
  const cwd = join(root, 'work'); const stateDir = join(root, 'state'); const bin = join(root, 'acp.mjs');
  await mkdir(cwd); await mkdir(stateDir); await copyFile(fixture, bin); await chmod(bin, 0o755);
  const adapter = createAntigravityAdapter(() => bin);
  const started: { close(): unknown }[] = [];
  t.after(async () => { for (const r of started) await Promise.resolve(r.close()).catch(() => {}); });
  const launch = async (over: Record<string, unknown> = {}) => {
    const events: Record<string, any>[] = [];
    const exited = Promise.withResolvers<Error | undefined>();
    const runtime = await adapter.start({
      id: 'agy-test', cwd, stateDir, access: presets['allow-all'], onEvent: e => events.push(e as Record<string, any>),
      onExit: e => exited.resolve(e), ...over,
    });
    started.push(runtime);
    return { runtime, events, exited: exited.promise };
  };
  await assert.rejects(launch({ access: normalize({ network: 'off' }) }), /network/);
  // seed mapping then resume with network off is refused before spawning
  const seeded = await launch();
  await seeded.runtime.close();
  await assert.rejects(launch({ access: normalize({ network: 'off' }) }), /network/);

  // explicit open step: permission request from fixture is unattended and cannot ask a human -> rejected
  await assert.rejects(launch({
    stateDir: join(root, 'state-off'),
    dispatch: { kind: 'step', env: {}, capsuleDir: cwd },
  }), /network: off/);
  const step = await launch({
    stateDir: join(root, 'state-step'),
    dispatch: { kind: 'step', env: {}, access: { network: 'open', files: 'workspace' }, capsuleDir: cwd },
  });
  await step.runtime.prompt('permission');
  for (let i = 0; i < 300 && step.runtime.options!().busy; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(step.events.some(e => e.type === 'message_end' && String(e.message?.content?.[0]?.text).includes('reject_once')));
  assert.ok(!step.events.some(e => e.type === 'extension_ui_request'));
  await step.runtime.close();
});

test('agy task parser: two incremental updates, cumulative result once, repeated final ignored, invalid/zero usage and errors', () => {
  const p = new AgyTaskParser();
  p.feed(JSON.stringify({ type: 'step_update', text_delta: 'Hel' }));
  p.feed(JSON.stringify({ type: 'step_update', text_delta: 'lo', usage: { input: 10, output: 5 } }));
  p.feed(JSON.stringify({ type: 'step_update', usage: { input: 20, output: 3 } }));
  p.feed(JSON.stringify({ type: 'result', status: 'success', result: 'Hello', usage: { input: 99, output: 99 } }));
  p.feed(JSON.stringify({ type: 'result', status: 'success', result: 'ignored', usage: { input: 99, output: 99 } }));
  assert.equal(p.tokens(), 38, 'result snapshot is not added on top of step updates');
  assert.equal(p.text(), 'Hello');
  p.feed('{bad'); p.feed(JSON.stringify({ type: 'step_update', usage: { input: -1, output: 'x' } }));
  assert.equal(p.tokens(), 38);

  const onlyResult = new AgyTaskParser();
  onlyResult.feed(JSON.stringify({ type: 'step_update', usage: {} }));
  onlyResult.feed(JSON.stringify({ type: 'result', status: 'success', result: 'x', usage: { input: 7, output: 3 } }));
  assert.equal(onlyResult.tokens(), 10);
  const dup = new AgyTaskParser();
  dup.feed(JSON.stringify({ type: 'result', status: 'success', result: 'x', usage: { input: 7, output: 3 } }));
  dup.feed(JSON.stringify({ type: 'result', status: 'success', result: 'x', usage: { input: 7, output: 3 } }));
  assert.equal(dup.tokens(), 10);
  const bad = new AgyTaskParser();
  bad.feed(JSON.stringify({ type: 'result', status: 'failed', errors: ['boom'] }));
  assert.equal(bad.tokens(), 0);
  assert.match(bad.error(), /boom/);
  assert.equal(supportsUsage('antigravity'), true);

  const sp = new StreamParser('antigravity');
  sp.feed(JSON.stringify({ type: 'step_update', text_delta: 'ok', usage: { input: 2, output: 1 } }));
  assert.equal(sp.tokens(), 3);
  assert.equal(sp.text(), 'ok');
  const cr = new ContextReader('antigravity', () => new Date('2026-01-01T00:00:00Z'));
  const folded = cr.feed(JSON.stringify({ type: 'step_update', model: 'gemini-test', usage: { input: 4, output: 2 } }));
  assert.equal(folded?.tokens, 6);
  assert.equal(folded?.model, 'gemini-test');
});

test('agy task run: argv/env, usage/report/context, over-limit kill, cancel, no usage and failed result', async t => {
  const work = await tmp(t);
  const ok = await fakeAgy(t, `cat >/dev/null
echo '{"type":"init","model":"gemini-test"}'
echo '{"type":"step_update","text_delta":"done","usage":{"input":4,"output":2}}'
echo '{"type":"result","status":"success","result":"all done","usage":{"input":4,"output":2}}'
`);
  const facts = { ...harnessFacts, antigravity: { ...antigravityFacts, uses: { ...antigravityFacts.uses, task: true } } };
  const r = agyRunner(ok, facts);
  const args = await r.innerArgv({ harness: 'antigravity' as never, model: 'gemini-test', effort: '' });
  assert.equal(args[0], ok);
  assert.deepEqual(args.slice(1), ['-p', '--output-format', 'stream-json', '--model', 'gemini-test']);
  const cmd = await r.command(spec(work), 'pftk_x');
  assert.equal(cmd.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(cmd.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
  const seen: unknown[] = [];
  const out = await r.run(new AbortController().signal, spec(work), n => seen.push(n));
  assert.equal(out.err, null);
  assert.deepEqual(out.result, { report: 'all done', tokens: 6, tokenCapped: false });
  assert.ok(seen.includes(6));
  assert.ok(out.result.tokens <= 1000);

  // over limit kills and caps
  const over = await fakeAgy(t, `cat >/dev/null
echo '{"type":"step_update","usage":{"input":10,"output":1}}'
sleep 30
`);
  const capped = await agyRunner(over, facts).run(new AbortController().signal, spec(work, 5));
  assert.equal(capped.result.tokenCapped, true);
  assert.equal(capped.result.tokens, 11);
  assert.equal(capped.err, null);

  // cancel stops the run without error
  const slow = await fakeAgy(t, `cat >/dev/null
echo '{"type":"step_update","usage":{"input":1,"output":1}}'
sleep 30
`);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort('cancel'), 150);
  const canceled = await agyRunner(slow, facts).run(ctl.signal, spec(work, 100));
  assert.equal(canceled.err, null);
  assert.equal(canceled.result.tokens, 2);

  // no usage fails measurement; failed result fails with its error
  const none = await fakeAgy(t, `cat >/dev/null
echo '{"type":"result","status":"success","result":"no tokens"}'
`);
  const noUse = await agyRunner(none, facts).run(new AbortController().signal, spec(work));
  assert.match(noUse.err?.message ?? '', /no token usage/);
  const failed = await fakeAgy(t, `cat >/dev/null
echo '{"type":"result","status":"failed","errors":["upstream down"]}'
`);
  const fail = await agyRunner(failed, facts).run(new AbortController().signal, spec(work));
  assert.match(fail.err?.message ?? '', /upstream down/);

  // default facts keep task off (0c gap); injected facts admit in manager
  const off = await agyRunner(ok).run(new AbortController().signal, spec(work));
  assert.match(off.err?.message ?? '', /does not support task/);
  const data = await tmp(t); const ws = await tmp(t);
  const m = new Manager({
    store: new Store(data), facts: facts as never, resolve: async () => ['antigravity:gemini-test'],
    workDir: async () => ws, runner: { run: async () => ({ result: { report: 'ok', tokens: 2, tokenCapped: false }, err: null }) },
  });
  t.after(() => m.close());
  const tk = await m.spawn({ project: 'p', prompt: 'hi' });
  for (let i = 0; i < 200; i++) {
    const got = await m.show(tk.id);
    if (got.state === 'completed') { assert.equal(got.tokens_consumed, 2); break; }
    if (i === 199) assert.fail(`task stayed ${got.state}`);
    await new Promise(r => setTimeout(r, 10));
  }
});

test('draft skips agy by draft capability and keeps the manual-edit hint without spawning', async t => {
  const dir = await tmp(t);
  let called = false;
  const state = await tmp(t);
  await assert.rejects(draftChat({
    candidates: ['antigravity:gemini-test'], system: 's', prompt: 'p', cwd: dir, signal: new AbortController().signal,
    executable: () => { called = true; return undefined; }, baseEnv: process.env, state,
  }), /不支持草稿对话.*草稿已保留.*手动编辑/);
  assert.equal(called, false);
});
