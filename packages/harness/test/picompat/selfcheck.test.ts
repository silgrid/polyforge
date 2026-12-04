// The Pi extension self-check (polyforge#286 dev.29 HX2; cut-list M3, V as the reference): V's own cases
// (apps/workstation/service/test/pi-extensions.test.ts) on the merged module, then what the merge adds — the set's
// tree digest in the cache key (Go piEmbeddedResourceDigest), a set without handshakes (the step's subagent and
// guard), the caller's signal, the refusal classes. Go: runtime/picompat_cache_test.go TestPiCompatibilityCache,
// picompat_cancel_test.go, picompat_flight_test.go, picompat_timeout_test.go (their V-shaped equivalents).
import assert from 'node:assert/strict';
import { mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPiSelfCheck, piExtensionHandshake, piInstallation, type PiExtensionStatus } from '@polyforge/harness/picompat';
import { bundled, setup } from './helpers.ts';

const T = { timeout: 60_000 };
const degradedReason = (status: PiExtensionStatus | undefined) => status?.state === 'degraded' ? status.reason : '';
const sessionSet = (root: string) => ({ root, extensions: bundled, label: 'Bundle 的 pi-extensions' });

test('checks once per Pi installation in a private HOME, then launches both extensions with their tools (Go TestPiCompatibilityCache)', T, async t => {
  const { binary, root, runs } = await setup(t);
  const extensions = createPiSelfCheck({ set: sessionSet(root) });
  const real = await realpath(root);
  const expected = { args: ['-e', join(real, 'bg-tasks', 'index.ts'), '-e', join(real, 'subagents', 'index.ts')],
    tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop', 'Agent', 'steer_subagent', 'get_subagent_result'] };
  // pending until a native start checked this installation, also while that check runs
  assert.deepEqual(await extensions.status(binary), { state: 'pending' });
  // concurrent starts share the one check
  const checking = Promise.all([extensions.launch(binary), extensions.launch(binary)]);
  assert.deepEqual(await extensions.status(binary), { state: 'pending' });
  assert.deepEqual(await checking, [expected, expected]);
  assert.deepEqual(await extensions.launch(binary), expected);
  assert.deepEqual(await extensions.check(binary), { launch: expected });
  assert.deepEqual(await extensions.status(binary), { state: 'enabled' });
  const [run, ...more] = await runs();
  assert.deepEqual(more, []);
  assert.deepEqual(run!.args, ['--mode', 'rpc', '--no-session', '--offline', '--no-approve', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-context-files', '--no-extensions', ...expected.args]);
  // nothing of the operator's environment or configuration reaches the check, and its HOME is gone afterwards
  assert.deepEqual(Object.keys(run!.env).sort(), ['HOME', 'LC_ALL', 'PATH', 'PI_OFFLINE', 'PI_TELEMETRY', 'TMPDIR']);
  assert.equal(run!.cwd, run!.env.HOME);
  assert.notEqual(run!.env.HOME, process.env.HOME);
  await assert.rejects(stat(run!.env.HOME!), { code: 'ENOENT' });

  // replacing Pi, even in place, is another installation: it is checked again
  await rm(binary);
  await writeFile(binary, (await import('./helpers.ts')).fakePi, { mode: 0o700 });
  assert.deepEqual(await extensions.launch(binary), expected);
  assert.equal((await runs()).length, 2);
});

test('a change anywhere in the set\'s tree is another key: checked again, the old verdict no longer applies', T, async t => {
  const { binary, root, runs } = await setup(t);
  const extensions = createPiSelfCheck({ set: sessionSet(root) });
  assert.ok(await extensions.launch(binary));
  assert.ok(await extensions.launch(binary));
  assert.equal((await runs()).length, 1);
  // a file no entry names (a helper module) changes the digest too
  await writeFile(join(root, 'subagents', 'runtime.ts'), 'export const x = 1;\n');
  assert.deepEqual(await extensions.status(binary), { state: 'pending' });
  assert.ok(await extensions.launch(binary));
  assert.equal((await runs()).length, 2);
  // a broken edit is caught by the next check, not served from the old verdict
  await writeFile(join(root, 'subagents', 'index.ts'), 'export default BROKEN');
  assert.equal(await extensions.launch(binary), undefined);
  assert.equal((await runs()).length, 3);
  assert.match(degradedReason(await extensions.status(binary)), /^Failed to load extension "pi-extensions\/subagents\/index\.ts"/);
});

test('a failed check names the reason and its class and keeps the installation without the extensions', T, async t => {
  for (const [contents, reason, kind] of [
    [{ subagents: 'export default BROKEN' },
      /^Failed to load extension "pi-extensions\/subagents\/index\.ts": ParseError: Missing semicolon\.$/, 'pi_api'],
    // a protocol 1 extension fails against this host
    [{ subagents: '// HELLO subagents 1 Agent' }, /^subagents 未发出协议 2 的握手，或声明的工具与主机清单不一致。$/, 'pi_tool_registration'],
    [{ subagents: '// HELLO subagents 3 Agent,steer_subagent,get_subagent_result' }, /^subagents 未发出协议 2 的握手/, 'pi_tool_registration'],
    [{ 'bg-tasks': '// no handshake' }, /^bg-tasks 未发出协议 2 的握手，或声明的工具与主机清单不一致。$/, 'pi_tool_registration'],
    // a tool the allowlist would not name (or one it names that is missing) fails the check too
    [{ 'bg-tasks': '// HELLO bg-tasks 2 bg_run,bg_status,bg_output,bg_stop,bg_kill' }, /^bg-tasks 未发出协议 2/, 'pi_tool_registration'],
    [{ subagents: '// HELLO subagents 2 Agent,get_subagent_result' }, /^subagents 未发出协议 2/, 'pi_tool_registration'],
    [{ subagents: '// HELLO subagents 2 Task' }, /^subagents 未发出协议 2/, 'pi_tool_registration'],
  ] as const) {
    const { binary, root, runs } = await setup(t, contents);
    const extensions = createPiSelfCheck({ set: sessionSet(root) });
    const verdict = await extensions.check(binary);
    assert.ok('kind' in verdict);
    assert.equal(verdict.kind, kind);
    assert.match(verdict.reason, reason);
    assert.equal(await extensions.launch(binary), undefined);
    assert.match(degradedReason(await extensions.status(binary)), reason);
    assert.equal((await runs()).length, 1);
  }
  // a set without its files never starts Pi
  const { dir, binary, root, runs } = await setup(t);
  await rm(join(root, 'subagents'), { recursive: true });
  const missingFile = createPiSelfCheck({ set: sessionSet(root) });
  assert.deepEqual(await missingFile.check(binary), { reason: '缺少 pi-extensions/subagents/index.ts。', kind: 'pi_resources' });
  assert.deepEqual(await missingFile.status(binary), { state: 'degraded', reason: '缺少 pi-extensions/subagents/index.ts。' });
  const missingDir = createPiSelfCheck({ set: sessionSet(join(dir, 'absent')) });
  assert.equal(await missingDir.launch(binary), undefined);
  assert.deepEqual(await missingDir.status(binary), { state: 'degraded', reason: '缺少 Bundle 的 pi-extensions 目录。' });
  assert.deepEqual(await runs(), []);
  // the label defaults to the root's name
  assert.deepEqual(await createPiSelfCheck({ set: { root: join(dir, 'absent'), extensions: bundled } }).check(binary),
    { reason: '缺少 absent 目录。', kind: 'pi_resources' });
  // nothing is known before a check, and reading the state never starts one
  const unchecked = createPiSelfCheck({ set: sessionSet(root) });
  assert.deepEqual(await unchecked.status(binary), { state: 'pending' });
  assert.deepEqual(await runs(), []);
  // a Pi that cannot start at all
  const absent = await createPiSelfCheck({ set: sessionSet(join(dir, 'bundle', 'pi-extensions')) }).check(join(dir, 'no-such-pi'));
  assert.ok('kind' in absent);
  assert.equal(absent.kind, 'pi_resources'); // the subagents directory is gone: resources first, Pi never starts
});

test('a Pi that cannot start is pi_version', T, async t => {
  const { dir, root } = await setup(t);
  const verdict = await createPiSelfCheck({ set: sessionSet(root) }).check(join(dir, 'no-such-pi'));
  assert.ok('kind' in verdict);
  assert.equal(verdict.kind, 'pi_version');
  assert.match(verdict.reason, /^无法启动 Pi：spawn .*no-such-pi ENOENT$/);
});

test('a timed-out check degrades that start only; the next start checks again (Go TestPiCompatibilityTotalBudgetAndReap, TestPiCompatibilityDeadlineSuccessNotCached)', T, async t => {
  const { binary, root, runs } = await setup(t, { subagents: '// HELLO subagents 2 Agent,steer_subagent,get_subagent_result HANG' });
  const extensions = createPiSelfCheck({ set: sessionSet(root), timeoutMs: 500 });
  assert.deepEqual(await extensions.check(binary), { reason: 'Pi 未在 1 秒内完成自检。', kind: 'pi_timeout' });
  assert.deepEqual(await extensions.status(binary), { state: 'degraded', reason: 'Pi 未在 1 秒内完成自检。' });
  assert.equal(await extensions.launch(binary), undefined);
  assert.equal((await runs()).length, 2);
});

test('a native start that dies loading one of the extensions turns them off for that installation', T, async t => {
  const { binary, root } = await setup(t);
  const extensions = createPiSelfCheck({ set: sessionSet(root) });
  const launch = await extensions.launch(binary);
  assert.ok(launch);
  const entry = launch.args[3];
  // another extension (the operator's) failing is not ours to turn off; neither is any other exit
  assert.equal(await extensions.startFailed(binary, new Error('Pi RPC exited (1): Error: Failed to load extension "/home/op/.pi/agent/extensions/x.ts": boom')), false);
  assert.equal(await extensions.startFailed(binary, new Error('Pi RPC startup timed out')), false);
  assert.deepEqual(await extensions.status(binary), { state: 'enabled' });
  assert.equal(await extensions.startFailed(binary, new Error(`Pi RPC exited (1): Error: Failed to load extension "${entry}": Error: boom\nHint: Start without extensions using "pi -ne".`)), true);
  assert.deepEqual(await extensions.status(binary),
    { state: 'degraded', reason: 'Failed to load extension "pi-extensions/subagents/index.ts": Error: boom' });
  assert.equal(await extensions.launch(binary), undefined);
});

test('the extensions the owner turned off stay in the check and out of the launch', T, async t => {
  const { binary, root, runs } = await setup(t);
  let off: string[] = ['subagents'];
  const extensions = createPiSelfCheck({ set: sessionSet(root), disabled: () => off });
  const real = await realpath(root);
  assert.deepEqual(await extensions.launch(binary), { args: ['-e', join(real, 'bg-tasks', 'index.ts')], tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop'] });
  off = [];
  assert.equal((await extensions.launch(binary))!.tools.length, 7);
  assert.equal((await runs()).length, 1);
});

test('a set without handshakes (the step agent\'s subagent and guard) is proven by Pi loading it and answering', T, async t => {
  const { dir, binary, runs } = await setup(t);
  const root = join(dir, 'step-agent');
  await mkdir(join(root, 'extensions', 'subagent'), { recursive: true });
  await mkdir(join(root, 'extensions', 'guard'), { recursive: true });
  await mkdir(join(root, 'agents'), { recursive: true });
  await writeFile(join(root, 'extensions', 'subagent', 'index.ts'), 'export default () => {};\n');
  await writeFile(join(root, 'extensions', 'guard', 'index.ts'), 'export default () => {};\n');
  await writeFile(join(root, 'agents', 'worker.md'), '# worker\n');
  const set = { root, extensions: [
    { id: 'subagent', entry: 'extensions/subagent/index.ts', tools: ['subagent'], handshake: false },
    { id: 'guard', entry: 'extensions/guard/index.ts', tools: [], handshake: false },
  ] };
  const step = createPiSelfCheck({ set, timeoutMs: 10_000 });
  const real = await realpath(root);
  assert.deepEqual(await step.check(binary), { launch: {
    args: ['-e', join(real, 'extensions', 'subagent', 'index.ts'), '-e', join(real, 'extensions', 'guard', 'index.ts')], tools: ['subagent'] } });
  // the agent definition is part of the set's tree: editing it is another key
  await writeFile(join(root, 'agents', 'worker.md'), '# worker v2\n');
  assert.ok('launch' in await step.check(binary));
  assert.equal((await runs()).length, 2);
  // a guard Pi cannot load refuses the set (the dispatch), with its class
  await writeFile(join(root, 'extensions', 'guard', 'index.ts'), 'BROKEN');
  assert.deepEqual(await step.check(binary),
    { reason: 'Failed to load extension "step-agent/extensions/guard/index.ts": ParseError: Missing semicolon.', kind: 'pi_api' });
});

test('the caller\'s signal ends only its own wait; the check completes and is kept (Go TestPiCompatibilityCancellation, TestPiCompatibilityOneWaiterCancelKeepsTheFlightForTheOthers, TestPiCompatibilityAbandonedFlightIsReapedBeforeTheNextProbe)', T, async t => {
  const { binary, root, runs } = await setup(t, { subagents: '// HELLO subagents 2 Agent,steer_subagent,get_subagent_result HANG' });
  const extensions = createPiSelfCheck({ set: sessionSet(root), timeoutMs: 1500 });
  const controller = new AbortController();
  const waiting = extensions.check(binary, controller.signal);
  const other = extensions.check(binary);
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(waiting, { message: 'pi compatibility check: context canceled' });
  // the other caller still gets the shared check's verdict
  assert.deepEqual(await other, { reason: 'Pi 未在 2 秒内完成自检。', kind: 'pi_timeout' });
  assert.equal((await runs()).length, 1);
  await assert.rejects(extensions.check(binary, AbortSignal.abort()), { message: 'pi compatibility check: context canceled' });
  await assert.rejects(extensions.check(binary, AbortSignal.timeout(1)), /pi compatibility check: context (deadline exceeded|canceled)/);
});

test('the installation identity: a bare name resolves on PATH; replacing the file changes it', T, async t => {
  const { dir, binary } = await setup(t);
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved}`;
  t.after(() => { process.env.PATH = saved; });
  const byName = await piInstallation('pi.mjs');
  assert.equal(byName, await piInstallation(binary));
  assert.ok(byName.startsWith(`${await realpath(binary)}\0`));
  await rm(binary);
  await writeFile(binary, 'changed', { mode: 0o700 });
  assert.notEqual(await piInstallation(binary), byName);
  assert.equal(await piInstallation('no-such-harness-anywhere'), 'no-such-harness-anywhere');
});

test('recognizes only the extensions\' handshake notify', T, () => {
  const notify = (message: string) => ({ type: 'extension_ui_request', id: 'n', method: 'notify', message });
  assert.deepEqual(piExtensionHandshake(notify(JSON.stringify({ polyforgeExtension: 'bg-tasks', protocol: 1, version: '0.1.0', tools: ['bg_run'] }))),
    { id: 'bg-tasks', protocol: 1, tools: ['bg_run'] });
  for (const event of [notify('{"hello":1}'), notify('plain text'), notify('[1]'),
    { ...notify(JSON.stringify({ polyforgeExtension: 'bg-tasks', protocol: 1 })), method: 'confirm' },
    { type: 'message_end', message: JSON.stringify({ polyforgeExtension: 'bg-tasks' }) }]) {
    assert.equal(piExtensionHandshake(event), undefined);
  }
});
