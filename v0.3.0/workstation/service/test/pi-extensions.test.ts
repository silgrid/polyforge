// carries: v0.3.0/workstation/service/pi-extensions.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { bundledPiExtensions, createPiExtensions, piExtensionHandshake } from '../pi-extensions.ts';
import type { PiExtensionStatus } from '../pi-extensions.ts';
import { createSettingsService } from '../settings-service.ts';

const degradedReason = (status: PiExtensionStatus | undefined) => status?.state === 'degraded' ? status.reason : '';

// Stands in for Pi: it "loads" each -e file in order (a file saying BROKEN makes it exit as Pi does), sends the
// handshake a file names (HELLO <id> <protocol> <tool,…>) as Pi's session_start would, then answers RPC commands unless a
// file says HANG. Each run is logged next to the script.
const fakePi = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(new URL('./runs.jsonl', import.meta.url), JSON.stringify({ args, cwd: process.cwd(), env: process.env }) + '\\n');
const entries = args.flatMap((arg, index) => arg === '-e' ? [args[index + 1]] : []);
const texts = entries.map(entry => readFileSync(entry, 'utf8'));
const broken = entries.find((entry, index) => texts[index].includes('BROKEN'));
if (broken) {
  process.stderr.write('Error: Failed to load extension "' + broken + '": ParseError: Missing semicolon.\\nHint: Start without extensions using "pi -ne".\\n');
  process.exit(1);
}
for (const [index, text] of texts.entries()) {
  const hello = /HELLO (\\S+) (\\d+) (\\S+)/.exec(text);
  if (hello) process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: String(index), method: 'notify',
    message: JSON.stringify({ polyforgeExtension: hello[1], protocol: Number(hello[2]), version: 'fixture', tools: hello[3].split(',') }) }) + '\\n');
}
const hang = texts.some(text => text.includes('HANG'));
let buffer = '';
for await (const chunk of process.stdin) {
  buffer += chunk;
  for (let end; (end = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(end + 1)) {
    const { id, type } = JSON.parse(buffer.slice(0, end));
    if (!hang) process.stdout.write(JSON.stringify({ id, type: 'response', command: type, success: true, data: {} }) + '\\n');
  }
}
`;

async function setup(t: TestContext, contents: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-pi-extensions-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'pi.mjs');
  await writeFile(binary, fakePi, { mode: 0o700 });
  const root = join(dir, 'bundle', 'pi-extensions');
  for (const { id, tools } of bundledPiExtensions) {
    await mkdir(join(root, id), { recursive: true });
    await writeFile(join(root, id, 'index.ts'), contents[id] ?? `// HELLO ${id} 1 ${tools.join(',')}\nexport default () => {};\n`);
  }
  const runs = async () => {
    const text = await readFile(join(dir, 'runs.jsonl'), 'utf8').catch(() => '');
    return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { args: string[]; cwd: string; env: Record<string, string> });
  };
  return { dir, binary, root, runs };
}

test('checks once per Pi installation in a private HOME, then launches both extensions with their tools', async t => {
  const { binary, root, runs } = await setup(t);
  const extensions = createPiExtensions({ root });
  const real = await realpath(root);
  const expected = { args: ['-e', join(real, 'bg-tasks', 'index.ts'), '-e', join(real, 'subagents', 'index.ts')],
    tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop', 'Agent'] };
  // Settings says 尚未检测 until a native start checked this installation, also while that check runs.
  assert.deepEqual(extensions.status(binary), { state: 'pending' });
  // Concurrent starts share the one check.
  const checking = Promise.all([extensions.launch(binary), extensions.launch(binary)]);
  assert.deepEqual(extensions.status(binary), { state: 'pending' });
  assert.deepEqual(await checking, [expected, expected]);
  assert.deepEqual(await extensions.launch(binary), expected);
  assert.deepEqual(extensions.status(binary), { state: 'enabled' });
  const [run, ...more] = await runs();
  assert.deepEqual(more, []);
  assert.deepEqual(run.args, ['--mode', 'rpc', '--no-session', '--offline', '--no-approve', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-context-files', '--no-extensions', ...expected.args]);
  // Nothing of the operator's environment or configuration reaches the check, and its HOME is gone afterwards.
  assert.deepEqual(Object.keys(run.env).sort(), ['HOME', 'LC_ALL', 'PATH', 'PI_OFFLINE', 'PI_TELEMETRY', 'TMPDIR']);
  assert.equal(run.cwd, run.env.HOME);
  assert.notEqual(run.env.HOME, process.env.HOME);
  await assert.rejects(stat(run.env.HOME), { code: 'ENOENT' });

  // Replacing Pi, even in place, is another installation: it is checked again.
  await rm(binary);
  await writeFile(binary, fakePi, { mode: 0o700 });
  assert.deepEqual(await extensions.launch(binary), expected);
  assert.equal((await runs()).length, 2);
});

test('a failed check names the reason in Settings and keeps the installation\'s sessions without the extensions', async t => {
  for (const [contents, reason] of [
    [{ subagents: 'export default BROKEN' },
      /^Failed to load extension "pi-extensions\/subagents\/index\.ts": ParseError: Missing semicolon\.$/],
    [{ subagents: '// HELLO subagents 2 Agent' }, /^subagents 未发出协议 1 的握手，或声明的工具与主机清单不一致。$/],
    [{ 'bg-tasks': '// no handshake' }, /^bg-tasks 未发出协议 1 的握手，或声明的工具与主机清单不一致。$/],
    // A tool the allowlist would not name (or one it names that is missing) fails the check too.
    [{ 'bg-tasks': '// HELLO bg-tasks 1 bg_run,bg_status,bg_output,bg_stop,bg_kill' }, /^bg-tasks 未发出协议 1/],
    [{ subagents: '// HELLO subagents 1 Task' }, /^subagents 未发出协议 1/],
  ] as const) {
    const { binary, root, runs } = await setup(t, contents);
    const extensions = createPiExtensions({ root });
    assert.equal(await extensions.launch(binary), undefined);
    assert.match(degradedReason(extensions.status(binary)), reason);
    assert.equal(await extensions.launch(binary), undefined);
    assert.equal((await runs()).length, 1);
    const settings = createSettingsService({ bin: '', cwd: root, probePi: false, piExtensionStatus: () => extensions.status(binary) });
    const read = await settings.read(() => {});
    assert.match(degradedReason(read.piExtensions), reason);
    assert.equal(Object.hasOwn(read.issues, 'piExtensions'), false);
  }
  // A Bundle without the files never starts Pi.
  const { dir, binary, root, runs } = await setup(t);
  await rm(join(root, 'subagents'), { recursive: true });
  const missingFile = createPiExtensions({ root });
  assert.equal(await missingFile.launch(binary), undefined);
  assert.deepEqual(missingFile.status(binary), { state: 'degraded', reason: '缺少 pi-extensions/subagents/index.ts。' });
  const missingDir = createPiExtensions({ root: join(dir, 'absent') });
  assert.equal(await missingDir.launch(binary), undefined);
  assert.deepEqual(missingDir.status(binary), { state: 'degraded', reason: '缺少 Bundle 的 pi-extensions 目录。' });
  assert.deepEqual(await runs(), []);
  // Nothing is known before a check, and Settings never starts one; without a Pi Settings has no state at all.
  const unchecked = createPiExtensions({ root });
  assert.deepEqual(unchecked.status(binary), { state: 'pending' });
  const settings = createSettingsService({ bin: '', cwd: root, probePi: false, piExtensionStatus: () => unchecked.status(binary) });
  assert.deepEqual((await settings.read(() => {})).piExtensions, { state: 'pending' });
  assert.deepEqual(await runs(), []);
  const noPi = createSettingsService({ bin: '', cwd: root, probePi: false, piExtensionStatus: () => undefined });
  assert.equal(Object.hasOwn(await noPi.read(() => {}), 'piExtensions'), false);
});

test('a timed-out check degrades that start only; the next start checks again', async t => {
  const { binary, root, runs } = await setup(t, { subagents: '// HELLO subagents 1 Agent HANG' });
  const extensions = createPiExtensions({ root, timeoutMs: 500 });
  assert.equal(await extensions.launch(binary), undefined);
  assert.deepEqual(extensions.status(binary), { state: 'degraded', reason: 'Pi 未在 1 秒内完成自检。' });
  assert.equal(await extensions.launch(binary), undefined);
  assert.equal((await runs()).length, 2);
});

test('a native start that dies loading one of the extensions turns them off for that installation', async t => {
  const { binary, root } = await setup(t);
  const extensions = createPiExtensions({ root });
  const launch = await extensions.launch(binary);
  assert.ok(launch);
  const entry = launch.args[3];
  // Another extension (the operator's) failing is not ours to turn off; neither is any other exit.
  assert.equal(extensions.startFailed(binary, new Error('Pi RPC exited (1): Error: Failed to load extension "/home/op/.pi/agent/extensions/x.ts": boom')), false);
  assert.equal(extensions.startFailed(binary, new Error('Pi RPC startup timed out')), false);
  assert.deepEqual(extensions.status(binary), { state: 'enabled' });
  assert.equal(extensions.startFailed(binary, new Error(`Pi RPC exited (1): Error: Failed to load extension "${entry}": Error: boom\nHint: Start without extensions using "pi -ne".`)), true);
  assert.deepEqual(extensions.status(binary),
    { state: 'degraded', reason: 'Failed to load extension "pi-extensions/subagents/index.ts": Error: boom' });
  assert.equal(await extensions.launch(binary), undefined);
});

test('recognizes only the extensions\' handshake notify', () => {
  const notify = (message: string) => ({ type: 'extension_ui_request', id: 'n', method: 'notify', message });
  assert.deepEqual(piExtensionHandshake(notify(JSON.stringify({ polyforgeExtension: 'bg-tasks', protocol: 1, version: '0.1.0', tools: ['bg_run'] }))),
    { id: 'bg-tasks', protocol: 1, tools: ['bg_run'] });
  for (const event of [notify('{"hello":1}'), notify('plain text'), notify('[1]'),
    { ...notify(JSON.stringify({ polyforgeExtension: 'bg-tasks', protocol: 1 })), method: 'confirm' },
    { type: 'message_end', message: JSON.stringify({ polyforgeExtension: 'bg-tasks' }) }]) {
    assert.equal(piExtensionHandshake(event), undefined);
  }
});
