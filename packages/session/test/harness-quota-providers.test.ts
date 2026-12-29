// carries: packages/session/src/harness/quota/*.ts packages/session/src/harness/account/*.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AccountEntry, QuotaWindow } from '@polyforge/contract';
import { claudeLoginOnly } from '@polyforge/contract/host';
import { accountProviders } from '../src/harness/account/index.ts';
import { antigravityMeters } from '../src/harness/quota/antigravity.ts';
import { claudeMeters } from '../src/harness/quota/claude.ts';
import { codexMeters } from '../src/harness/quota/codex.ts';
import { later } from '../../../test/fixtures/teardown.ts';

const T = { timeout: 60_000 };
const account: AccountEntry = { id: 'default', state: 'signed-in', credential: 'login' };
const sample = () => readFile(new URL('./fixtures/agy-usage.json', import.meta.url), 'utf8');

const answer = (report?: unknown) => [
  { type: 'system', subtype: 'init', tools: [] },
  { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Total cost: $0.00' }] },
    ...(report !== undefined && { usage_report: report }) },
  { type: 'result', subtype: 'success', num_turns: 0 },
].map(line => `${JSON.stringify(line)}\n`).join('');
const limits = (rows: unknown) => answer({ session: { total_cost_usd: 0 }, rate_limits: { limits: rows, extra_usage: null } });
const row = (kind: string, percent: unknown, resets_at: unknown, scope?: unknown) =>
  ({ kind, group: kind === 'session' ? 'session' : 'weekly', percent, resets_at, scope, severity: 'normal', is_active: false });

test('Claude Code: the documented rows become windows, one for a model or a surface with its name in the id and label', () => {
  const model = (display_name: string) => ({ model: { display_name }, surface: null });
  assert.deepEqual(claudeMeters(limits([
    row('session', 42, '2026-12-25T12:45:00Z', null),
    row('weekly_all', 63.5, '2026-12-28T03:00:00+08:00'),
    row('weekly_scoped', 7, '2026-12-28T00:00:00Z', model('Opus')),
    row('weekly_scoped', 0, null, model('Sonnet')),
    row('weekly_scoped', 1, null, { model: null, surface: { display_name: 'Cowork' } }),
    row('monthly_new', 88, '2027-01-01T00:00:00Z'),
  ]), false), [
    { type: 'limit', id: 'session', label: '5 小时', usedPercent: 42, resetsAt: '2026-12-25T12:45:00.000Z' },
    { type: 'limit', id: 'weekly_all', label: '每周', usedPercent: 63.5, resetsAt: '2026-12-27T19:00:00.000Z' },
    { type: 'limit', id: 'weekly_scoped:Opus', label: '每周 Opus', usedPercent: 7, resetsAt: '2026-12-28T00:00:00.000Z' },
    { type: 'limit', id: 'weekly_scoped:Sonnet', label: '每周 Sonnet', usedPercent: 0 },
    { type: 'limit', id: 'weekly_scoped:Cowork', label: '每周 Cowork', usedPercent: 1 },
    { type: 'limit', id: 'monthly_new', label: 'monthly_new', usedPercent: 88, resetsAt: '2027-01-01T00:00:00.000Z' },
  ]);
});

test('Claude Code: no report is no figures, rate limits gone null only a failure where there were some', () => {
  for (const known of [false, true]) assert.equal(claudeMeters(answer(), known), undefined);
  const none = answer({ session: {}, rate_limits: null });
  assert.equal(claudeMeters(none, false), undefined);
  assert.throws(() => claudeMeters(none, true));
  for (const known of [false, true]) {
    assert.throws(() => claudeMeters(limits(null), known), 'the fetch failed');
    assert.deepEqual(claudeMeters(limits([]), known), [], 'a plan without limits');
    assert.throws(() => claudeMeters('no JSON\n', known));
  }
});

test('Claude Code: what a row leaves out is absent, not 0', () => {
  assert.deepEqual(claudeMeters(limits([row('session', null, 'soon'), { kind: 'weekly_all' }]), false),
    [{ type: 'limit', id: 'session', label: '5 小时' }, { type: 'limit', id: 'weekly_all', label: '每周' }]);
});

test('Antigravity: a real answer gives each group\'s windows, used where it says what is left', async () => {
  const meters = antigravityMeters(await sample()) as QuotaWindow[];
  assert.deepEqual(meters.map(({ usedPercent, ...meter }) => ({ ...meter, used: usedPercent?.toFixed(2) })), [
    { type: 'limit', id: 'gemini-weekly', label: 'Gemini Models 每周', resetsAt: '2026-12-26T06:31:53.000Z', used: '0.05' },
    { type: 'limit', id: 'gemini-5h', label: 'Gemini Models 5 小时', resetsAt: '2026-12-25T12:15:58.000Z', used: '0.00' },
    { type: 'limit', id: '3p-weekly', label: 'Claude and GPT models 每周', used: '0.00' },
    { type: 'limit', id: '3p-5h', label: 'Claude and GPT models 5 小时', used: '0.00' },
  ]);
});

test('Antigravity: a window without its share is unknown, not 0, and an answer of another shape is a failure', () => {
  const usage = (groups: unknown) => JSON.stringify({ status: 'SUCCESS', command: { data: { groups } } });
  assert.deepEqual(antigravityMeters(usage([{ name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_amount: 12 }, { id: 'gemini-daily', window: 'daily', remaining_fraction: 0 }] }])), [
    { type: 'limit', id: 'gemini-weekly', label: 'Gemini Models 每周' },
    { type: 'limit', id: 'gemini-daily', label: 'Gemini Models daily', usedPercent: 100 },
  ]);
  assert.deepEqual(antigravityMeters(usage([])), []);
  for (const broken of ['', '{}', 'signed out', usage(null), usage([{ name: 'Gemini Models' }]), usage([{ name: 'Gemini Models', buckets: [{}] }])]) {
    assert.throws(() => antigravityMeters(broken), Error, broken);
  }
});

const window = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null = null) => ({ usedPercent, windowDurationMins, resetsAt });
type Row = ReturnType<typeof window> | null;
const bucket = (limitId: string | null, primary: Row, secondary: Row = null, limitName: string | null = null) => ({ limitId, limitName, primary, secondary });

test('Codex: the plan\'s two windows come first, those of one model carry its name, and a window is named by its length', () => {
  const plan = bucket('codex', window(12, 300, 1798203600), window(34.5, 10080));
  assert.deepEqual(codexMeters({ rateLimits: plan, rateLimitsByLimitId: {
    codex_luna: bucket('codex_luna', window(1, 300), null, 'Luna'), codex: plan } }), [
    { type: 'limit', id: 'codex:primary', label: '5 小时', usedPercent: 12, resetsAt: '2026-12-25T13:00:00.000Z' },
    { type: 'limit', id: 'codex:secondary', label: '每周', usedPercent: 34.5 },
    { type: 'limit', id: 'codex_luna:primary', label: '5 小时 Luna', usedPercent: 1 },
  ]);
  const labels = (...minutes: (number | null)[]) => minutes.map(length =>
    (codexMeters({ rateLimits: bucket(null, window(0, length)), rateLimitsByLimitId: null })[0] as QuotaWindow).label);
  assert.deepEqual(labels(43200, 1440, 180, null), ['30 天', '1 天', '3 小时', '额度']);
  assert.deepEqual(codexMeters({ rateLimits: bucket('codex', null), rateLimitsByLimitId: null }), [], 'a plan without limits');
});

async function commands(t: TestContext, script: string) {
  const root = await mkdtemp(join(tmpdir(), 'pf-quota-provider-'));
  const [home, tmp, log, binary] = ['home', 'tmp', 'calls.jsonl', "a harness ' $binary.mjs"].map(name => join(root, name)) as [string, string, string, string];
  await Promise.all([mkdir(home), mkdir(tmp)]);
  await writeFile(binary, `#!/usr/bin/env node
import { appendFileSync, readdirSync } from 'node:fs';
const log = ${JSON.stringify(log)};
appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), files: readdirSync('.'),
  password: process.env.PF_STATION_PASSWORD, update: process.env.AGY_CLI_DISABLE_AUTO_UPDATE, codexHome: process.env.CODEX_HOME, configDir: process.env.CLAUDE_CONFIG_DIR }) + '\\n');
${script}
`, { mode: 0o700 });
  const env: Record<string, string> = { HOME: home, TMPDIR: tmp, PF_STATION_PASSWORD: 'fixture-secret' };
  const before = Object.keys(env).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  later(t, async () => {
    for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const { claude, antigravity, codex } = accountProviders(() => binary, join(root, 'state'));
  return { calls, root, tmp, claude: claude.quota!, antigravity: antigravity.quota!, codex: codex.quota! };
}
const signal = () => new AbortController().signal;

test('Claude Code runs /usage in an empty directory gone afterwards, and nothing for an account signed in without a subscription', T, async t => {
  const { claude, calls, root, tmp } = await commands(t, `process.stdout.write(${JSON.stringify(limits([row('session', 42, null)]))});`);
  for (const credential of ['api-key', 'other'] as const) {
    assert.equal(await claude.read({ ...account, credential }, { signal: signal(), known: true }), undefined);
  }
  assert.deepEqual(await calls(), []);
  assert.deepEqual(await claude.read(account, { signal: signal(), known: false }),
    [{ type: 'limit', id: 'session', label: '5 小时', usedPercent: 42 }]);
  const { credential: _, ...unsaid } = account;
  assert.equal((await claude.read(unsaid, { signal: signal(), known: false }))?.length, 1);
  const [call] = await calls();
  const settings = { ...claudeLoginOnly, env: { ...claudeLoginOnly.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '' } };
  assert.deepEqual(call.args, ['--settings', JSON.stringify(settings), '-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode',
    '--strict-mcp-config', '--tools', '']);
  assert.deepEqual(call.files, []);
  assert.ok(call.cwd.startsWith(tmp), call.cwd);
  assert.equal(call.password, undefined);
  assert.equal((await claude.read({ ...account, id: 'b' }, { signal: signal(), known: false }))?.length, 1);
  assert.deepEqual((await calls()).map(({ configDir }) => configDir), [undefined, undefined, join(root, 'state', 'claude-accounts', 'b', '.claude')]);
  assert.deepEqual(await readdir(tmp), []);
  assert.equal(claude.interval, 0);
  assert.equal(claude.note, '官方没有说明能不能定时查，默认关闭');
});

test('Antigravity runs its usage command, and an exit code is a failure', T, async t => {
  const { antigravity, calls } = await commands(t, `process.stdout.write(${JSON.stringify(await sample())});`);
  assert.equal((await antigravity.read(account, { signal: signal(), known: false }))?.length, 4);
  const [{ args, password, update }] = await calls();
  assert.deepEqual({ args, password, update }, { args: ['usage', '--json'], password: undefined, update: '1' });
  assert.equal(antigravity.interval, 60);
  const failing = await commands(t, 'process.stdout.write(\'{"command":{"data":{"groups":[]}}}\'); process.exitCode = 1;');
  await assert.rejects(failing.antigravity.read(account, { signal: signal(), known: false }));
  await assert.rejects(failing.claude.read(account, { signal: signal(), known: false }));
});

test('Codex is asked for its limits, not for one that signs in with a key, and a refusal is a failure', T, async t => {
  const limits = { rateLimits: bucket('codex', window(12, 300)), rateLimitsByLimitId: null };
  const answering = (last: unknown) => `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  appendFileSync(log, JSON.stringify({ method, params }) + '\\n');
  process.stdout.write(JSON.stringify({ id, ...(method === 'initialize' ? { result: {} } : ${JSON.stringify(last)}) }) + '\\n');
}).on('close', () => process.exit());`;
  const { codex, calls, root } = await commands(t, answering({ result: limits }));
  for (const credential of ['api-key', 'other'] as const) {
    assert.equal(await codex.read({ ...account, credential }, { signal: signal(), known: true }), undefined);
  }
  assert.deepEqual(await calls(), []);
  assert.deepEqual(await codex.read(account, { signal: signal(), known: false }),
    [{ type: 'limit', id: 'codex:primary', label: '5 小时', usedPercent: 12 }]);
  assert.deepEqual((await calls()).at(-1), { method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
  await codex.read({ ...account, id: 'b' }, { signal: signal(), known: false });
  assert.deepEqual((await calls()).filter(call => call.args).map(call => call.codexHome), [undefined, join(root, 'home', '.codex', 'polyforge-b')]);
  assert.equal(codex.interval, 60);
  const refused = await commands(t, answering({ error: { code: -32603, message: 'failed to fetch codex rate limits' } }));
  await assert.rejects(refused.codex.read(account, { signal: signal(), known: false }), /failed to fetch/);
});

test('a query stopped halfway is over at once, though a process its command started still holds the output', T, async t => {
  const { claude, antigravity, calls, tmp } = await commands(t, `import { spawn } from 'node:child_process';
const holder = spawn('sleep', ['40'], { stdio: 'inherit' });
appendFileSync(log, JSON.stringify({ holder: holder.pid }) + '\\n');`);
  for (const [index, source] of [claude, antigravity].entries()) {
    const stop = new AbortController();
    const reading = source.read(account, { signal: stop.signal, known: false }).then(() => 'answered', () => 'stopped');
    let holder: number | undefined;
    while (holder === undefined) {
      holder = (await calls())[2 * index + 1]?.holder;
      await delay(10);
    }
    stop.abort();
    const ended = await Promise.race([reading, delay(10_000, 'still waiting', { ref: false })]);
    process.kill(holder, 'SIGKILL');
    assert.equal(ended, 'stopped');
  }
  assert.deepEqual(await readdir(tmp), []);
});

test('a query stopped halfway kills its command, one stopped before starts none, and one without a command fails', T, async t => {
  const { claude, antigravity, codex, calls, tmp } = await commands(t, 'setInterval(() => {}, 1000);');
  for (const [index, source] of [claude, antigravity, codex].entries()) {
    const stop = new AbortController();
    const reading = assert.rejects(source.read(account, { signal: stop.signal, known: false }));
    while ((await calls()).length === index) await new Promise(resolve => setTimeout(resolve, 10));
    stop.abort();
    await reading;
    await assert.rejects(source.read(account, { signal: AbortSignal.abort(), known: false }));
  }
  assert.equal((await calls()).length, 3);
  assert.deepEqual(await readdir(tmp), []);
  const none = accountProviders(() => undefined, '/nonexistent');
  for (const { quota } of [none.claude, none.antigravity, none.codex]) await assert.rejects(quota!.read(account, { signal: signal(), known: false }));
});
