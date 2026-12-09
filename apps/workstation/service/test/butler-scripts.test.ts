// carries: workflows/_butler/watch.mjs workflows/_butler/pending.mjs workflows/_butler/handbook.md
// The butler's shipped scripts against a fake pf: the watcher pulls without waking anyone, wakes once for a stopped
// run (not again after a restart), leaves at its run limit with exit 75, files a ruled ticket only on the primary host;
// pending.mjs keeps the list the host shows; every pf command the handbook gives is one pf's own usage takes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '@polyforge/pf-cli/kernel';

const scripts = fileURLToPath(new URL('../../../../workflows/_butler/', import.meta.url));

const fakePf = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.env.FAKE_PF_DIR;
// As pf: --json and --profile <Cell> are global flags, before the verb.
const raw = process.argv.slice(2);
const args = [...raw];
while (args[0] === '--json' || args[0] === '--profile') args.splice(0, args[0] === '--profile' ? 2 : 1);
const late = args.find(arg => arg === '--json' || arg === '--profile');
if (late) { process.stderr.write('pf: unexpected argument "' + late + '"\\n'); process.exit(2); }
appendFileSync(join(dir, 'calls.log'), JSON.stringify({ raw, args, actor: process.env.PF_ACTOR ?? null }) + '\\n');
const name = args[0] === 'ops' ? 'ops-' + args[1] : args[0] === 'file' ? 'file-' + args[1] : args[0];
try { process.stdout.write(readFileSync(join(dir, name + '.json'), 'utf8')); }
catch { process.stderr.write('pf: no answer for ' + name + '\\n'); process.exit(1); }
`;

function fixture(t: TestContext, answers: Record<string, unknown>, watch: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-scripts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pf = join(root, 'pf');
  writeFileSync(pf, fakePf);
  chmodSync(pf, 0o755);
  for (const [name, value] of Object.entries(answers)) writeFileSync(join(root, `${name}.json`), JSON.stringify(value));
  const dir = join(root, 'state');
  const handbook = join(root, 'handbook.md');
  writeFileSync(handbook, '# 通用手册\n手册正文\n');
  const env = { PATH: process.env.PATH ?? '', HOME: root, PF_BIN: pf, FAKE_PF_DIR: root, PF_ACTOR: 'butler' };
  const write = (name: string, value: unknown) => writeFileSync(join(root, `${name}.json`), JSON.stringify(value));
  const node = (script: string, args: string[], timeoutMs = 30_000) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
    const child = spawn(process.execPath, [join(scripts, script), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
  });
  const watchArgs = ['--dir', dir, '--project', 'alpha', '--handbook', handbook];
  if (Object.keys(watch).length) {
    const { mkdirSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'watch.json'), JSON.stringify(watch));
  }
  const calls = () => readFileSync(join(root, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { raw: string[]; args: string[]; actor: string });
  return { root, dir, write, node, watchArgs, calls };
}

const quick = { pullSeconds: 1, statusSeconds: 0, settleSeconds: 0, heartbeatSeconds: 0 };
const running = { machine_id: 'm1', jobs: [{ work_item_id: 'wi_1', slug: 'alpha#1', status: 'running', last_work_ago_sec: 10 },
  { work_item_id: 'wi_9', slug: 'other#9', status: 'parked' }] };

test('the watcher pulls and reads quietly, and leaves at its run limit with exit 75 and nothing to judge', { timeout: 30_000 }, async t => {
  const f = fixture(t, { 'ops-pull': { enqueued: ['wi_1'], held: [] }, 'ops-status': running, queue: { items: [] } }, quick);
  const result = await f.node('watch.mjs', [...f.watchArgs, '--max-minutes', '0.05']);
  assert.equal(result.code, 75, result.err);
  assert.match(result.out, /到时续起/);
  const calls = f.calls();
  assert.ok(calls.some(call => call.args.join(' ') === 'ops pull --project alpha'));
  assert.ok(calls.some(call => call.args.join(' ') === 'queue --project alpha'));
  assert.ok(calls.every(call => call.actor === 'butler'));
  assert.ok(existsSync(join(f.dir, 'heartbeat.json')));
  assert.match(readFileSync(join(f.dir, 'watch.log'), 'utf8'), /pulled wi_1/);
  assert.equal(existsSync(join(f.dir, 'watch.pid')), false);
});

test('a stopped run of the project wakes the butler once, with the handbooks and the event; a restart does not wake for it again', { timeout: 30_000 }, async t => {
  const parked = { machine_id: 'm1', jobs: [{ work_item_id: 'wi_1', slug: 'alpha#1', status: 'parked', spawn_n: 3 },
    { work_item_id: 'wi_9', slug: 'other#9', status: 'parked' }] };
  const f = fixture(t, { 'ops-pull': { enqueued: [], held: [] }, 'ops-status': parked, queue: { items: [] } }, quick);
  const { mkdirSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(join(f.dir, 'project-handbook.md'), '项目规矩正文\n');
  const woke = await f.node('watch.mjs', f.watchArgs);
  assert.equal(woke.code, 0, woke.err);
  for (const part of ['# 通用手册', '手册正文', '项目规矩正文', '# 本次事件', 'alpha#1 停了：parked', '# 现状快照', '处理完按手册重起本脚本']) {
    assert.ok(woke.out.includes(part), `the summary carries ${part}`);
  }
  assert.ok(!woke.out.includes('other#9 停了'), 'another project is not this butler\'s');
  const again = await f.node('watch.mjs', [...f.watchArgs, '--max-minutes', '0.05']);
  assert.equal(again.code, 75, 'the same event wakes no one again');
});

test('a ready ticket held too long, and a check that fails, wake the butler', { timeout: 30_000 }, async t => {
  const f = fixture(t, { 'ops-pull': { enqueued: [], held: [{ work_item: 'wi_2', reason: 'waiting for the executor\'s primary host' }] },
    'ops-status': running, queue: { items: [] } }, { ...quick, heldMinutes: 0, checks: [{ name: 'release', run: [process.execPath, '-e', 'process.exit(3)'], everyMinutes: 0 }] });
  const woke = await f.node('watch.mjs', f.watchArgs);
  assert.equal(woke.code, 0, woke.err);
  assert.match(woke.out, /就绪票 wi_2 被挡住/);
  assert.match(woke.out, /检查 release 没过（exit 3）/);
});

test('a filing rule files its ticket ready with its idempotency key, only on the user\'s primary host', { timeout: 30_000 }, async t => {
  const rule = { lane: 'batch', goal: '一批落地', count: [process.execPath, '-e', 'console.log(JSON.stringify({count: 4, key: "abc"}))'], min: 3, everyMinutes: 0 };
  const f = fixture(t, { 'ops-pull': { enqueued: [], held: [] }, 'ops-status': running, queue: { items: [] }, whoami: { primary_machine_id: 'm2' },
    'file-create': { id: 'wi_new' } }, { ...quick, file: [rule] });
  await f.node('watch.mjs', [...f.watchArgs, '--max-minutes', '0.05']);
  assert.ok(!f.calls().some(call => call.args[0] === 'file'), 'another host is the primary: nothing filed');
  f.write('whoami', { primary_machine_id: 'm1' });
  await f.node('watch.mjs', [...f.watchArgs, '--max-minutes', '0.05']);
  const filed = f.calls().filter(call => call.args[0] === 'file');
  assert.deepEqual(filed[0]?.args, ['file', 'create', '--project', 'alpha', '--bundle', 'batch', '--goal', '一批落地', '--ready', '--idem', 'butler:batch:abc']);
});

test('the watcher speaks to its own Cell', { timeout: 60_000 }, async t => {
  const rule = { lane: 'batch', goal: '一批落地', count: [process.execPath, '-e', 'console.log(JSON.stringify({count: 4, key: "abc"}))'], min: 1, everyMinutes: 0 };
  const answers = { 'ops-pull': { enqueued: [], held: [] }, 'ops-status': running, queue: { items: [] }, whoami: { primary_machine_id: 'm1' },
    'file-create': { id: 'wi_new' } };
  const { mkdirSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  // Every call the watcher makes — the reads, the pull, whoami and the filing — goes to the Cell gmi, --json still before the verb.
  const toGmi = (f: ReturnType<typeof fixture>) => {
    const calls = f.calls();
    for (const verb of ['ops pull', 'ops status', 'queue', 'whoami', 'file create']) {
      assert.ok(calls.some(call => call.args.join(' ').startsWith(verb)), `the watcher called pf ${verb}`);
    }
    for (const call of calls) {
      const prefix = call.args[0] === 'file' ? ['--profile', 'gmi'] : ['--profile', 'gmi', '--json'];
      assert.deepEqual(call.raw, [...prefix, ...call.args], `pf ${call.args.join(' ')} speaks to gmi`);
    }
  };

  const flagged = fixture(t, answers, { ...quick, file: [rule] });
  assert.equal((await flagged.node('watch.mjs', [...flagged.watchArgs, '--profile', 'gmi', '--max-minutes', '0.05'])).code, 75);
  toGmi(flagged);

  const recorded = fixture(t, answers, { ...quick, file: [rule] });
  mkdirSync(recorded.dir, { recursive: true });
  writeFileSync(join(recorded.dir, 'butler.json'), JSON.stringify({ cell: 'gmi', project: 'alpha' }));
  assert.equal((await recorded.node('watch.mjs', [...recorded.watchArgs, '--max-minutes', '0.05'])).code, 75);
  toGmi(recorded);

  const neither = fixture(t, answers, { ...quick, file: [rule] });
  assert.equal((await neither.node('watch.mjs', [...neither.watchArgs, '--max-minutes', '0.05'])).code, 75);
  const calls = neither.calls();
  assert.ok(calls.some(call => call.args.join(' ') === 'ops pull --project alpha'));
  assert.ok(calls.every(call => !call.raw.includes('--profile')), 'with no Cell given pf resolves it itself');
});

/** Polls `ready` every 50 ms until it holds, failing after `ms`. */
async function until(ready: () => boolean, what: string, ms = 10_000) {
  for (const deadline = Date.now() + ms; !ready();) {
    assert.ok(Date.now() < deadline, `waited ${ms} ms for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('a hub gate stops pulling and filing until it lifts', { timeout: 60_000 }, async t => {
  const rule = { lane: 'batch', goal: '一批落地', count: [process.execPath, '-e', 'console.log(JSON.stringify({count: 4, key: "abc"}))'], min: 1, everyMinutes: 0 };
  const answers = { 'ops-pull': { enqueued: [], held: [] }, 'ops-status': running, queue: { items: [] }, whoami: { primary_machine_id: 'm1' },
    'file-create': { id: 'wi_new' } };
  const { mkdirSync, unlinkSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  const gated = (gate: string) => {
    const f = fixture(t, answers, { ...quick, file: [rule] });
    mkdirSync(f.dir, { recursive: true });
    writeFileSync(join(f.dir, 'hub-gate.json'), gate);
    return f;
  };
  const count = (calls: { args: string[] }[], verb: string) => calls.filter(call => call.args.join(' ').startsWith(verb)).length;
  const closed = JSON.stringify({ waiting: true, cell: 'gmi', current: '0.3.0-rc.1', required: '0.3.0-rc.4' });

  const f = gated(closed);
  assert.equal((await f.node('watch.mjs', [...f.watchArgs, '--max-minutes', '0.05'])).code, 75);
  const shut = f.calls();
  assert.equal(count(shut, 'ops pull'), 0, 'no pull while the AIHub is too old');
  assert.equal(count(shut, 'file create'), 0, 'no ruled ticket while the AIHub is too old');
  assert.ok(count(shut, 'queue') >= 1, 'the watcher still reads how the work runs');

  // The gate is lifted while the watcher runs: it pulls again without a restart.
  const before = shut.length;
  const lifting = f.node('watch.mjs', [...f.watchArgs, '--max-minutes', '0.1']);
  await until(() => count(f.calls().slice(before), 'queue') >= 1, 'the second run to read the queue');
  assert.equal(count(f.calls().slice(before), 'ops pull'), 0, 'still gated before the file goes');
  unlinkSync(join(f.dir, 'hub-gate.json'));
  assert.equal((await lifting).code, 75);
  assert.ok(count(f.calls().slice(before), 'ops pull') >= 1, 'the lifted gate lets it pull');

  const open = gated(JSON.stringify({ waiting: false }));
  assert.equal((await open.node('watch.mjs', [...open.watchArgs, '--max-minutes', '0.05'])).code, 75);
  assert.ok(count(open.calls(), 'ops pull') >= 1, 'a gate not waiting does not stop pulling');

  const broken = gated('{"waiting": tr');
  assert.equal((await broken.node('watch.mjs', [...broken.watchArgs, '--max-minutes', '0.05'])).code, 75);
  assert.ok(count(broken.calls(), 'ops pull') >= 1, 'an unreadable gate is no gate');
  const named = readFileSync(join(broken.dir, 'watch.log'), 'utf8').split('\n').filter(line => line.includes('hub-gate.json'));
  assert.equal(named.length, 1, `one log line names the unreadable gate: ${named.join(' / ')}`);
});

test('pullSeconds 0 never pulls', { timeout: 60_000 }, async t => {
  const answers = { 'ops-pull': { enqueued: [], held: [] }, 'ops-status': running, queue: { items: [] } };
  const off = fixture(t, answers, { pullSeconds: 0, statusSeconds: 1 });
  assert.equal((await off.node('watch.mjs', [...off.watchArgs, '--max-minutes', '0.1'])).code, 75);
  assert.equal(off.calls().filter(call => call.args[0] === 'ops' && call.args[1] === 'pull').length, 0, 'pullSeconds 0 turns pulling off');
  assert.ok(off.calls().filter(call => call.args[0] === 'queue').length >= 1, 'the watcher still reads the queue');

  const negative = fixture(t, answers, { pullSeconds: -5, statusSeconds: 1 });
  assert.equal((await negative.node('watch.mjs', [...negative.watchArgs, '--max-minutes', '0.05'])).code, 75);
  assert.equal(negative.calls().filter(call => call.args[0] === 'ops' && call.args[1] === 'pull').length, 0, 'a negative period pulls no more than 0');
});

test('a week-old failed item does not wake the butler', { timeout: 60_000 }, async t => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const day = 86_400_000;
  const watcher = (items: unknown[]) => {
    const f = fixture(t, { 'ops-pull': { enqueued: [], held: [] }, 'ops-status': running, queue: { items } }, quick);
    return f.node('watch.mjs', [...f.watchArgs, '--max-minutes', '0.05']);
  };

  const old = await watcher([{ id: 'wi_3', slug: 'alpha#3', status: 'failed', updated_at: ago(8 * day) },
    { id: 'wi_4', slug: 'alpha#4', status: 'parked', updated_at: ago(8 * day) }]);
  assert.equal(old.code, 75, `items that stopped over a week ago wake no one: ${old.out}`);

  const fresh = await watcher([{ id: 'wi_3', slug: 'alpha#3', status: 'failed', updated_at: ago(60_000) }]);
  assert.equal(fresh.code, 0, fresh.err);
  assert.match(fresh.out, /alpha#3 处于 failed/);

  // An item whose age cannot be told still wakes: one wake too many beats one missed.
  for (const [name, item] of [['missing', { id: 'wi_5', slug: 'alpha#5', status: 'failed' }],
    ['unparsable', { id: 'wi_6', slug: 'alpha#6', status: 'parked', updated_at: 'last week' }]] as const) {
    const woke = await watcher([item]);
    assert.equal(woke.code, 0, `${name} updated_at wakes`);
    assert.match(woke.out, new RegExp(`${item.slug} 处于 ${item.status}`));
  }
});

test('a second watcher of the same project leaves at once', { timeout: 30_000 }, async t => {
  const f = fixture(t, { 'ops-pull': { enqueued: [], held: [] }, 'ops-status': running, queue: { items: [] } }, quick);
  const first = f.node('watch.mjs', [...f.watchArgs, '--max-minutes', '0.1']);
  for (let i = 0; i < 100 && !existsSync(join(f.dir, 'watch.pid')); i++) await new Promise(resolve => setTimeout(resolve, 50));
  const second = await f.node('watch.mjs', f.watchArgs);
  assert.equal(second.code, 0);
  assert.match(second.out, /已有一个盯事件脚本在跑/);
  assert.equal((await first).code, 75);
});

test('pending.mjs adds, lists and strikes out the questions the host shows', { timeout: 30_000 }, async t => {
  const f = fixture(t, {});
  const added = await f.node('pending.mjs', ['add', '--dir', f.dir, '--title', '要不要取消 alpha#3', '--body', '背景', '--slug', 'alpha#3',
    '--option', 'yes*=取消', '--option', 'no=留着']);
  assert.equal(added.code, 0, added.err);
  assert.equal(added.out.trim(), 'q1');
  assert.equal((await f.node('pending.mjs', ['add', '--dir', f.dir, '--title', '第二件'])).out.trim(), 'q2');
  const doc = JSON.parse(readFileSync(join(f.dir, 'pending.json'), 'utf8'));
  assert.deepEqual(doc.items[0].options, [{ id: 'yes', label: '取消', recommended: true }, { id: 'no', label: '留着' }]);
  assert.equal(doc.items[0].slug, 'alpha#3');
  assert.match((await f.node('pending.mjs', ['list', '--dir', f.dir])).out, /q1 {2}要不要取消 alpha#3\nq2 {2}第二件/);
  assert.match((await f.node('pending.mjs', ['done', '--dir', f.dir, 'q1'])).out, /q1 done/);
  assert.equal((await f.node('pending.mjs', ['add', '--dir', f.dir, '--title', '第三件'])).out.trim(), 'q3', 'numbers are not reused');
  assert.deepEqual(JSON.parse((await f.node('pending.mjs', ['list', '--dir', f.dir, '--json'])).out).map((item: { id: string }) => item.id), ['q2', 'q3']);
  assert.equal((await f.node('pending.mjs', ['add', '--dir', f.dir])).code, 2);
});

/** The usage lines `pf help <verb>` prints, without their trailing comments. */
async function usageOf(verb: string, home: string): Promise<string[]> {
  let out = '';
  const sink = { write(chunk: string | Uint8Array) { out += String(chunk); return true; } };
  const code = await run(['help', verb], { stdin: { fd: 0, readAll: () => Buffer.alloc(0) }, stdout: sink as never, stderr: sink as never,
    env: { HOME: home }, cwd: home });
  assert.equal(code, 0, `pf help ${verb}: ${out}`);
  const lines: string[] = [];
  for (const raw of out.split('\n')) {
    const line = raw.replace(/^usage: /, '').replace(/\s+#.*$/, '').trim();
    if (!line) break;
    if (line.startsWith(`pf ${verb}`)) lines.push(line);
  }
  return lines;
}

/** The flags an alternative of a usage line requires: those outside any [...]. */
function requiredFlags(alternative: string): string[] {
  let text = alternative;
  for (let before = ''; before !== text;) { before = text; text = text.replace(/\[[^[\]]*\]/g, ''); }
  return text.split(/\s+/).filter(word => word.startsWith('--'));
}

const literal = (word: string) => /^[a-z][a-z-]*$/.test(word);

test('every pf command the handbook gives is one pf takes: its verb and subcommand exist, and a command written with arguments carries the flags pf requires', { timeout: 30_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'butler-handbook-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const handbook = readFileSync(join(scripts, 'handbook.md'), 'utf8');
  const commands = [...handbook.matchAll(/`(pf [^`]+)`/g)].map(match => match[1]);
  assert.ok(commands.length >= 4, `the handbook gives pf commands: ${commands}`);
  for (const command of commands) {
    const words = command.split(/\s+/);
    const usage = await usageOf(words[1], home);
    assert.ok(usage.length, `${command}: pf has no verb ${words[1]}`);
    const own = words.slice(2);
    const subcommand = own.filter((word, index) => literal(word) && own.slice(0, index).every(literal));
    const matching = usage.filter(line => {
      const shape = line.split(/\s+/).slice(2);
      return subcommand.every((word, index) => shape[index] === word);
    });
    assert.ok(matching.length, `${command}: pf ${words[1]} has no such subcommand (${usage.join(' / ')})`);
    if (own.length === subcommand.length) continue;
    const given = new Set(own.filter(word => word.startsWith('--')).map(word => word.split('=')[0]));
    const takes = matching.some(line => line.split(' | ').some(alternative => requiredFlags(alternative).every(flag => given.has(flag))));
    assert.ok(takes, `${command}: pf requires ${matching.map(line => requiredFlags(line).join(' ')).join(' or ')} (${matching.join(' / ')})`);
  }
});
