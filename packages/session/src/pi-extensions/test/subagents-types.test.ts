// carries: packages/session/src/pi-extensions/subagents/{agent-files,profiles,model-choice,runtime,index,resume,settings}.ts packages/session/src/pi-extensions/test/fixtures/fake-pi-rpc.mjs
// SA3 of Pi subagent v2: custom subagent types from <data root>/agents/*.md (the format shared with Claude Code),
// with a fake `pi` and the fake Pi RPC peer (fixtures/fake-pi-rpc.mjs) behind the real guard. No Pi needed.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { PiContext, ToolResult } from '../common.ts';
import { listAgentFiles, parseAgentFile, serializeAgent, validateAgent } from '../subagents/agent-files.ts';
import { MISSING_MODEL, pickModel, registryHas } from '../subagents/model-choice.ts';
import { BUILTIN_PROFILES, USER_TYPE_PREAMBLE, loadProfiles } from '../subagents/profiles.ts';
import { registerSubagents } from '../subagents/index.ts';
import { SUBAGENT_NOTIFICATION_TYPE } from '../subagents/runtime.ts';
import { fakePi, pollUntil } from './helpers.ts';

type Context = { after(fn: () => unknown): void };
const fakeChild = fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs', import.meta.url));
const textOf = (result: ToolResult) => result.content.map(part => part.text).join('\n');
const detailsOf = (result: ToolResult) => result.details as any;

const reviewer = [
  '---',
  'name: reviewer',
  'description: Reviews a change for bugs',
  'model: default',
  'pi-tools: read, grep, find, ls',
  'claude-tools: [Read, Grep, Glob]',
  'color: blue        # a key of another tool: kept, not read',
  '---',
  '',
  'You review code. Report findings with paths.',
  '',
].join('\n');

function writeType(root: string, file: string, text: string) {
  mkdirSync(join(root, 'agents'), { recursive: true });
  writeFileSync(join(root, 'agents', file), text);
}

async function setup(t: Context, registry?: { find?(provider: string, id: string): unknown }) {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-sa3-'));
  writeType(root, 'reviewer.md', reviewer);
  const fake = fakePi();
  const agents = registerSubagents(fake.pi, {
    root, invocation: { command: process.execPath, args: [fakeChild] }, graceMs: 2_000, wakePollMs: 10, hostEnv: {},
  })!;
  const base = fake.ctx('session-1', root);
  const ctx = (registry ? { ...base, modelRegistry: registry } : base) as PiContext;
  t.after(async () => {
    await fake.emit('session_shutdown', ctx);
    await agents.settled();
    await rm(root, { recursive: true, force: true });
  });
  await fake.emit('session_start', ctx);
  let calls = 0;
  // In the foreground unless the test asks for the background.
  const call = (params: Record<string, unknown>) =>
    fake.tools.get('Agent')!.execute(`tool-${++calls}`, { run_in_background: false, ...params }, undefined, undefined, ctx);
  const argvOf = (agentId: string) => JSON.parse(readFileSync(join(root, 'subagents', 'session-1', agentId, 'argv.json'), 'utf8')) as string[];
  const startsOf = (agentId: string) => readFileSync(join(root, 'subagents', 'session-1', agentId, 'argv.log'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as string[]);
  return { root, fake, call, argvOf, startsOf };
}
const flag = (argv: string[], name: string) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;

test('format: a valid file, the shared keys, unknown keys kept as written, and a save round-trips', () => {
  const entry = parseAgentFile('reviewer.md', reviewer);
  assert.deepEqual(entry.errors, []);
  assert.deepEqual(entry.type, {
    name: 'reviewer', description: 'Reviews a change for bugs', prompt: 'You review code. Report findings with paths.', model: 'default',
    piTools: ['read', 'grep', 'find', 'ls'], claudeTools: ['Read', 'Grep', 'Glob'],
  });
  assert.equal(entry.extra, 'color: blue        # a key of another tool: kept, not read');
  const saved = serializeAgent(entry.type!, entry.extra);
  assert.deepEqual(parseAgentFile('reviewer.md', saved).type, entry.type);
  assert.match(saved, /\ncolor: blue {8}# a key/);

  // Block lists, block scalars, quotes, CRLF and a BOM; tool names are case-insensitive for Pi.
  const other = parseAgentFile('doc-writer.md', '\uFEFF---\r\nname: "doc-writer"\r\ndescription: >\r\n  Writes docs\r\n  for a module\r\npi-tools:\r\n  - Read\r\n  - write\r\npi-model: \'fixture/station-fixture-2\'\r\npi-thinking: high\r\nisolation: worktree\r\n---\r\nLine one\r\n\r\nLine two\r\n');
  assert.deepEqual(other.errors, []);
  assert.deepEqual(other.type, {
    name: 'doc-writer', description: 'Writes docs for a module', prompt: 'Line one\n\nLine two', model: 'inherit', piTools: ['read', 'write'],
    claudeTools: null, piModel: 'fixture/station-fixture-2', piThinking: 'high', isolation: 'worktree',
  });
  // Text that needs quoting is quoted.
  const tricky = { ...other.type!, description: 'Use when: "x", then #y' };
  assert.equal(parseAgentFile('doc-writer.md', serializeAgent(tricky)).type?.description, tricky.description);
});

test('format: every invalid case has a clear error and the file is never a usable type', () => {
  const head = (lines: string[], body = 'Prompt.') => `---\n${lines.join('\n')}\n---\n${body}\n`;
  const ok = ['name: t1', 'description: d', 'pi-tools: read'];
  const cases: [string, string, RegExp][] = [
    ['t1.md', 'no frontmatter', /须以 --- 开头/],
    ['t1.md', '---\nname: t1\n', /没有以 --- 结束/],
    ['t1.md', head(['description: d', 'pi-tools: read']), /缺少 name/],
    ['t1.md', head(['name: T1', 'description: d', 'pi-tools: read']), /只能用小写字母/],
    ['explore.md', head(['name: explore', 'description: d', 'pi-tools: read']), /内置类型，不能覆盖/],
    ['plan.md', head(['name: plan', 'description: d', 'pi-tools: read']), /内置类型/],
    ['t2.md', head(ok), /须与文件名一致（t1\.md）/],
    ['t1.md', head(['name: t1', 'pi-tools: read']), /缺少 description/],
    ['t1.md', head(['name: t1', `description: ${'x'.repeat(1025)}`, 'pi-tools: read']), /最多 1024/],
    ['t1.md', head(ok, ''), /系统提示词.*不能为空/],
    ['t1.md', head(ok, 'x'.repeat(33 * 1024)), /最多 32 KiB/],
    ['t1.md', head(['name: t1', 'description: d']), /至少要有 pi-tools 或 claude-tools/],
    ['t1.md', head(['name: t1', 'description: d', 'tools: Read, Grep']), /改用 pi-tools 和\/或 claude-tools/],
    ['t1.md', head(['name: t1', 'description: d', 'pi-tools: read, Agent, webfetch']), /不允许的工具：Agent, webfetch.*子代理不能再派子代理/],
    ['t1.md', head(['name: t1', 'description: d', 'pi-tools: []']), /pi-tools 至少列一个/],
    ['t1.md', head(['name: t1', 'description: d', 'claude-tools: Read, Task']), /claude-tools 不能包含 Task/],
    ['t1.md', head(['name: t1', 'description: d', 'claude-tools: "Read; rm"']), /无效的工具名/],
    ['t1.md', head([...ok, 'model: sonnet']), /model「sonnet」无效.*pi-model \/ claude-model/],
    // An older release's tier is not converted: the file says how to fix it.
    ['t1.md', head([...ok, 'model: tier:strong']), /model「tier:strong」无效：.*inherit、parent、default（主机默认回退链）/],
    ['t1.md', head([...ok, 'pi-model: --evil']), /pi-model「--evil」无效/],
    ['t1.md', head([...ok, 'pi-thinking: huge']), /pi-thinking 只能是/],
    ['t1.md', head([...ok, 'isolation: container']), /isolation 只能是 worktree/],
    ['t1.md', head([...ok, 'name: t1']), /name 重复出现/],
    ['t1.md', head([...ok, 'description2 = x']), /不是「键: 值」/],
    ['t1.md', head([...ok, 'model: {a: 1}']), /不支持对象写法/],
    ['t1.md', head([...ok, 'pi-model: "unterminated']), /双引号没有闭合/],
  ];
  for (const [file, text, error] of cases) {
    const entry = parseAgentFile(file, text);
    assert.equal(entry.type, undefined, `${file}: ${text}`);
    assert.match(entry.errors.join(' '), error, `${file}: ${text}`);
  }
  // The page's validation is the same one, per field.
  assert.deepEqual(Object.keys(validateAgent({ name: 'x', description: 'd', prompt: 'p', piTools: ['read'], model: 'nope' }).errors), ['model']);
});

test('loading: built-ins first and never overridden; invalid, symlinked, oversized and Claude-only files are reported, not loaded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-sa3-load-'));
  try {
    assert.deepEqual([...loadProfiles(root).profiles.keys()], ['general-purpose', 'explore']);
    writeType(root, 'reviewer.md', reviewer);
    writeType(root, 'explore.md', '---\nname: explore\ndescription: mine\npi-tools: bash\n---\nx\n');
    writeType(root, 'broken.md', '---\nname: broken\n---\n');
    writeType(root, 'claude-only.md', '---\nname: claude-only\ndescription: d\nclaude-tools: Read\n---\nx\n');
    writeType(root, 'big.md', `---\nname: big\n---\n${'x'.repeat(65 * 1024)}`);
    writeType(root, 'notes.txt', 'ignored');
    symlinkSync(join(root, 'agents', 'reviewer.md'), join(root, 'agents', 'linked.md'));
    const catalog = loadProfiles(root);
    assert.deepEqual([...catalog.profiles.keys()], ['general-purpose', 'explore', 'reviewer']);
    assert.equal(catalog.profiles.get('explore'), BUILTIN_PROFILES.get('explore'));
    const mine = catalog.profiles.get('reviewer')!;
    assert.deepEqual(mine.tools, ['read', 'grep', 'find', 'ls']);
    assert.equal(mine.systemPrompt, `${USER_TYPE_PREAMBLE}\n\nYou review code. Report findings with paths.`);
    assert.deepEqual([...catalog.invalid.keys()].sort(), ['big', 'broken', 'linked']);
    assert.match(catalog.invalid.get('linked')!.errors[0], /不跟随符号链接/);
    assert.match(catalog.invalid.get('big')!.errors[0], /超过 64 KiB/);
    assert.deepEqual([...catalog.claudeOnly], ['claude-only']);
    assert.equal(listAgentFiles(root).files.length, 6);
    // An unreadable directory means no custom types, never a throw.
    assert.deepEqual([...loadProfiles(join(root, 'missing')).profiles.keys()], ['general-purpose', 'explore']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a custom type\'s prompt, tools and model reach the child; the tool description lists it; a type added later is accepted', async t => {
  const { root, fake, call, argvOf } = await setup(t);
  const agent = fake.tools.get('Agent')!;
  assert.match(agent.description, /- reviewer: Reviews a change for bugs/);
  assert.match(agent.description, /Custom types are Markdown files in .*\/agents \(managed in Polyforge: 设置 → Harness → 子代理\)/);

  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { default: { model: 'fixture/strong-model', thinking: 'high' } } }));
  const result = await call({ description: 'review', prompt: 'ok', subagent_type: 'reviewer' });
  assert.equal(detailsOf(result).subagentType, 'reviewer');
  const argv = argvOf(detailsOf(result).agentId);
  assert.equal(flag(argv, '--tools'), 'read,grep,find,ls');
  assert.equal(flag(argv, '--model'), 'fixture/strong-model');
  assert.equal(flag(argv, '--thinking'), 'high');
  assert.match(flag(argv, '--append-system-prompt')!, /^You are a subagent:[\s\S]*\n\nYou review code\. Report findings with paths\.$/);
  assert.ok(argv.includes('--no-extensions'));

  // Written after the session started: accepted on the next call, with its pi-model and pi-thinking.
  writeType(root, 'scribe.md', '---\nname: scribe\ndescription: Writes\npi-tools: read, write\npi-model: fixture/scribe-model\npi-thinking: low\nmodel: default\n---\nWrite things.\n');
  const scribe = argvOf(detailsOf(await call({ description: 'w', prompt: 'ok', subagent_type: 'scribe' })).agentId);
  assert.deepEqual([flag(scribe, '--tools'), flag(scribe, '--model'), flag(scribe, '--thinking')], ['read,write', 'fixture/scribe-model', 'low']);

  // `model: parent` ignores the owner's default-chain setting; a built-in follows it.
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { model: { model: 'fixture/owner-chain' } } }));
  writeType(root, 'local.md', '---\nname: local\ndescription: d\nmodel: parent\npi-tools: ls\n---\nx\n');
  const local = argvOf(detailsOf(await call({ description: 'l', prompt: 'ok', subagent_type: 'local' })).agentId);
  assert.deepEqual([flag(local, '--model'), flag(local, '--thinking')], ['fixture/station-fixture', 'off']);
  const builtin = argvOf(detailsOf(await call({ description: 'b', prompt: 'ok' })).agentId);
  assert.equal(flag(builtin, '--model'), 'fixture/owner-chain');
});

test('unknown, invalid and Claude-only types fail with the list; a resume of a deleted type is refused', async t => {
  const { root, call } = await setup(t);
  await assert.rejects(call({ description: 'd', prompt: 'ok', subagent_type: 'nobody' }),
    /unknown subagent_type "nobody"; available: general-purpose, explore, reviewer\./);
  writeType(root, 'broken.md', '---\nname: broken\ndescription: d\npi-tools: read, Agent\n---\nx\n');
  await assert.rejects(call({ description: 'd', prompt: 'ok', subagent_type: 'broken' }),
    /subagent_type "broken" is defined in .*\/agents\/broken\.md but the file is invalid: pi-tools 里有不允许的工具：Agent/);
  writeType(root, 'cc.md', '---\nname: cc\ndescription: d\nclaude-tools: Read\n---\nx\n');
  await assert.rejects(call({ description: 'd', prompt: 'ok', subagent_type: 'cc' }), /"cc" is for Claude Code only \(its file has no pi-tools\)/);

  const done = await call({ description: 'd', prompt: 'ok', subagent_type: 'reviewer' });
  const agentId = detailsOf(done).agentId;
  // A resume keeps the type's current definition.
  writeType(root, 'reviewer.md', reviewer.replace('pi-tools: read, grep, find, ls', 'pi-tools: read'));
  await call({ description: 'again', prompt: 'ok', resume: agentId });
  writeFileSync(join(root, 'agents', 'reviewer.md'), 'garbage');
  await assert.rejects(call({ description: 'again', prompt: 'ok', resume: agentId }), /ran with profile "reviewer", which does not exist any more/);
});

test('a removed model falls back to the parent\'s and the result says so: registry check, unresolved default chain, and Pi\'s startup error', async t => {
  const known = new Set(['fixture/station-fixture', 'fixture/strong-model']);
  const { root, fake, call, argvOf, startsOf } = await setup(t, { find: (provider, id) => known.has(`${provider}/${id}`) ? {} : undefined });

  // The owner's default-chain model is not in this Pi's registry any more.
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { model: { model: 'fixture/removed', thinking: 'high' } } }));
  const gone = await call({ description: 'd', prompt: 'ok' });
  const goneArgv = argvOf(detailsOf(gone).agentId);
  assert.deepEqual([flag(goneArgv, '--model'), flag(goneArgv, '--thinking')], ['fixture/station-fixture', 'off']);
  assert.match(textOf(gone), /\[The subagent model fixture\/removed \(the host default chain\) is not available in Pi \(it was removed\); this agent runs on the parent session's model \(fixture\/station-fixture\) instead\.\]$/);
  assert.match(detailsOf(gone).modelFallback, /fixture\/removed/);

  // A type's default chain the host resolved to nothing, and one it has not published.
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { default: null } }));
  assert.match(textOf(await call({ description: 'd', prompt: 'ok', subagent_type: 'reviewer' })), /reviewer \(the host default chain\) is not available: the chain has no Pi model/);
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: {} }));
  assert.match(textOf(await call({ description: 'd', prompt: 'ok', subagent_type: 'reviewer' })), /is not resolved yet/);

  // The registry still lists it, but Pi exits at startup (`Model "…" not found`): the same agent starts again on the
  // parent's model; a background agent says so at start and in its notification.
  known.add('gone/model');
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: { model: { model: 'gone/model' } } }));
  const retried = await call({ description: 'd', prompt: 'ok' });
  assert.equal(detailsOf(retried).status, 'completed');
  assert.deepEqual(startsOf(detailsOf(retried).agentId).map(argv => flag(argv, '--model')), ['gone/model', 'fixture/station-fixture']);
  assert.match(textOf(retried), /The subagent model gone\/model is not available in Pi \(Model "gone\/model" not found\); this agent runs on the parent session's model \(fixture\/station-fixture\) instead\./);
  const bg = await call({ description: 'bg', prompt: 'ok', run_in_background: true });
  await pollUntil(() => fake.messages.some(item => item.message.customType === SUBAGENT_NOTIFICATION_TYPE), 'the notification');
  const notification = fake.messages.find(item => item.message.customType === SUBAGENT_NOTIFICATION_TYPE)!.message.content as string;
  assert.match(notification, /completed: bg[\s\S]*is not available in Pi \(Model "gone\/model" not found\)/);
  assert.equal(startsOf(detailsOf(bg).agentId).length, 2);

  // A type's pi-model that Pi cannot start is retried on the parent's model too.
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ subagents: {} }));
  writeType(root, 'g.md', '---\nname: g\ndescription: d\npi-tools: read\npi-model: gone/other\n---\nx\n');
  known.add('gone/other');
  const once = await call({ description: 'd', prompt: 'ok', subagent_type: 'g' }).then(textOf);
  assert.match(once, /not available in Pi \(Model "gone\/other" not found\)/);
});

test('model choice and the missing-model pattern (Pi 1.4.0 / 1.7.0 wording)', () => {
  const profile = { ...BUILTIN_PROFILES.get('explore')! };
  assert.deepEqual(pickModel(profile, { model: null }, undefined, 'p/m'), {});
  assert.deepEqual(pickModel({ ...profile, piThinking: 'low', model: 'parent' }, { model: { model: 'a/b' } }, undefined, 'p/m'), { thinking: 'low' });
  assert.equal(registryHas({ getAll: () => [{ id: 'bare' }] }, 'bare'), true);
  assert.equal(registryHas({ getAll: () => [{ id: 'bare' }] }, 'other'), false);
  assert.equal(registryHas({ find: () => { throw new Error('old API'); } }, 'a/b'), true);
  assert.ok(MISSING_MODEL.test('Error: Model "gone/x" not found. Use --list-models to see available models.'));
  // Known provider, unknown id: Pi warns and goes on with a custom id (no relaunch).
  assert.equal(MISSING_MODEL.test('Warning: Model "gone" not found for provider "fixture". Using custom model id.'), false);
});
