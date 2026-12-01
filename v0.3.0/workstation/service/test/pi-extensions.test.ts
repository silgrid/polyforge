// carries: v0.3.0/workstation/service/pi-extensions.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { bundledPiExtensions, createPiExtensions, piExtensionHandshake } from '../pi-extensions.ts';
import { createSettingsService } from '../settings-service.ts';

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
  // Concurrent starts share the one check.
  assert.deepEqual(await Promise.all([extensions.launch(binary), extensions.launch(binary)]), [expected, expected]);
  assert.deepEqual(await extensions.launch(binary), expected);
  assert.equal(extensions.issue(binary), undefined);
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
      /^Pi 扩展不可用：Failed to load extension "pi-extensions\/subagents\/index\.ts": ParseError: Missing semicolon\.$/],
    [{ subagents: '// HELLO subagents 2 Agent' }, /^Pi 扩展不可用：subagents 未发出协议 1 的握手，或声明的工具与主机清单不一致。$/],
    [{ 'bg-tasks': '// no handshake' }, /^Pi 扩展不可用：bg-tasks 未发出协议 1 的握手，或声明的工具与主机清单不一致。$/],
    // A tool the allowlist would not name (or one it names that is missing) fails the check too.
    [{ 'bg-tasks': '// HELLO bg-tasks 1 bg_run,bg_status,bg_output,bg_stop,bg_kill' }, /^Pi 扩展不可用：bg-tasks 未发出协议 1/],
    [{ subagents: '// HELLO subagents 1 Task' }, /^Pi 扩展不可用：subagents 未发出协议 1/],
  ] as const) {
    const { binary, root, runs } = await setup(t, contents);
    const extensions = createPiExtensions({ root });
    assert.equal(await extensions.launch(binary), undefined);
    assert.match(extensions.issue(binary) ?? '', reason);
    assert.equal(await extensions.launch(binary), undefined);
    assert.equal((await runs()).length, 1);
    const settings = createSettingsService({ bin: '', cwd: root, probePi: false, piExtensionIssue: () => extensions.issue(binary) });
    assert.match((await settings.read(() => {})).issues.piExtensions ?? '', reason);
  }
  // A Bundle without the files never starts Pi.
  const { dir, binary, root, runs } = await setup(t);
  await rm(join(root, 'subagents'), { recursive: true });
  const missingFile = createPiExtensions({ root });
  assert.equal(await missingFile.launch(binary), undefined);
  assert.equal(missingFile.issue(binary), 'Pi 扩展不可用：缺少 pi-extensions/subagents/index.ts。');
  const missingDir = createPiExtensions({ root: join(dir, 'absent') });
  assert.equal(await missingDir.launch(binary), undefined);
  assert.equal(missingDir.issue(binary), 'Pi 扩展不可用：缺少 Bundle 的 pi-extensions 目录。');
  assert.deepEqual(await runs(), []);
  // Nothing is known before a check, and Settings never starts one.
  const unchecked = createPiExtensions({ root });
  assert.equal(unchecked.issue(binary), undefined);
  assert.equal(unchecked.issue(undefined), undefined);
});

test('a timed-out check degrades that start only; the next start checks again', async t => {
  const { binary, root, runs } = await setup(t, { subagents: '// HELLO subagents 1 Agent HANG' });
  const extensions = createPiExtensions({ root, timeoutMs: 500 });
  assert.equal(await extensions.launch(binary), undefined);
  assert.equal(extensions.issue(binary), 'Pi 扩展不可用：Pi 未在 1 秒内完成自检。');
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
  assert.equal(extensions.issue(binary), undefined);
  assert.equal(extensions.startFailed(binary, new Error(`Pi RPC exited (1): Error: Failed to load extension "${entry}": Error: boom\nHint: Start without extensions using "pi -ne".`)), true);
  assert.equal(extensions.issue(binary), 'Pi 扩展不可用：Failed to load extension "pi-extensions/subagents/index.ts": Error: boom');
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
