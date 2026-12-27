// run.test.ts — the kernel's own red/green slices (TS-SPLIT §4 C0): with
// the station socket missing a business call answers the DAEMON-410
// envelope (station wording, interface.md §2); inside a step every
// non-step verb is refused before any wire call; a task's verbs, --profile
// in a step, the version face.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envelopeLine } from '@polyforge/contract/host';
import { versionJSON } from '../../src/kernel/index.ts';
import { probeTable } from './probes.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoRoot, runPf } from './helpers.ts';
import { fakeStation } from '../verbs-step/station.ts';
import { hostPauseExpectation } from '../replay/host-pause-expectations.ts';
import { deadSocketPath } from '../isolation.ts';

const DEAD = deadSocketPath();
const STEP = { PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: DEAD };
const stepRefused = (verb: string) =>
  `pf ${verb} refused inside a workflow step: step agents hold no aihub access — a step's one entry is \`pf step\` (\`pf step recall\`, \`pf step memory show\`, \`pf step remember\`, \`pf step hub\`), which the daemon mediates (step mode: PF_WI_ID=wi_st and PF_DAEMON_ID=m-test are set — unset both if this is not a workflow step)`;

test('run: the station socket missing → the DAEMON-410 envelope under --json, exit 1, nothing sent', { timeout: 10_000 }, async () => {
  const r = await runPf(['--json', 'pause', 'wi_x'], { PF_DAEMON_SOCKET: DEAD }, { table: probeTable });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.equal(
    r.stderr,
    envelopeLine({
      code: 'DAEMON-410',
      detail: `the Host's effective workspace index could not be read (GET /profiles: Get "http://daemon/profiles": dial unix ${DEAD}: connect: no such file or directory), so this command's Cell is unknown and nothing was sent — start or repair the station (open the Polyforge app and connect to this host) and retry, or name the Cell with --profile; pf doctor works without it`,
    }),
  );
  // --profile skips the index: the /aihub proxy's own dial failure is the DAEMON-410
  const p = await runPf(['--profile', 'alpha', 'cancel', 'wi_x'], { PF_DAEMON_SOCKET: DEAD }, { table: probeTable });
  assert.equal(p.code, 1);
  assert.equal(p.stderr, `pf: DAEMON-410: the daemon does not answer (dial unix ${DEAD}: connect: no such file or directory): AIHub business goes through the daemon's Cell connection and never dials a Hub directly — start the station (open the Polyforge app and connect to this host); pf doctor works without it\n`);
});

test('run: inside a step every data/management verb, doctor, and --profile are refused before any wire call', { timeout: 10_000 }, async () => {
  for (const argv of [['recall', '--project', 'polyforge', 'x'], ['file', 'create', '--goal', 'g'], ['workflows', 'list'], ['doctor'], ['run', 'show', 'wi_st']]) {
    const r = await runPf(argv, STEP);
    assert.deepEqual(r, { code: 1, stdout: '', stderr: `pf: DAEMON-403: ${stepRefused(argv[0]!)}\n` }, argv.join(' '));
  }
  const j = await runPf(['--json', 'queue'], STEP);
  assert.deepEqual(j, { code: 1, stdout: '', stderr: envelopeLine({ code: 'DAEMON-403', detail: stepRefused('queue') }) });
  const p = await runPf(['--profile', 'alpha', 'version'], STEP);
  assert.deepEqual(p, { code: 1, stdout: '', stderr: 'pf: DAEMON-403: --profile alpha refused inside a workflow step or task: an agent acts only within its owning Cell, which the daemon resolves from its own records\n' });
  // one marker alone is not a step
  const one = await runPf(['workflows', 'list'], { PF_WI_ID: 'wi_st', PF_DAEMON_ID: '' });
  assert.notEqual(one.stderr.includes('refused inside a workflow step'), true);
});

test('run: a task agent runs its reads only', { timeout: 10_000 }, async () => {
  const env = { PF_TASK_ID: 'task_1', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: DEAD };
  const r = await runPf(['file', 'show', 'wi_x'], env);
  assert.deepEqual(r, {
    code: 1,
    stdout: '',
    stderr: 'pf: DAEMON-403: pf file show wi_x refused inside a task agent: a task reads memories (`pf recall`, `pf memory show`) and watch snapshots (`pf watch <wi> --once`) only (PF_TASK_ID=task_1 is set — unset it if this is not a task)\n',
  });
  const l = await runPf(['task', 'list'], env);
  assert.match(l.stderr, /refused inside a task agent/);
  const v = await runPf(['version'], env);
  assert.deepEqual(v, { code: 0, stdout: 'dev\n', stderr: '' });
});

test('run: the version face (--version, version, --json, arity)', { timeout: 10_000 }, async () => {
  assert.deepEqual(await runPf(['--version'], {}), { code: 0, stdout: 'dev\n', stderr: '' });
  assert.deepEqual(await runPf(['--json', '--version'], {}), { code: 0, stdout: versionJSON() + '\n', stderr: '' });
  assert.deepEqual(await runPf(['--json', 'version'], {}), { code: 0, stdout: '{"version":"dev","capabilities":["cells-v1","config-host-cell-v1"],"contract":{"min":1,"max":1}}\n', stderr: '' });
  assert.deepEqual(await runPf(['version', 'x', 'y'], {}), { code: 1, stdout: '', stderr: 'pf: version: unexpected arguments [x y]\n' });
});

test('--json reads the same before and after the command, and stays with what follows --', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-json-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), PF_DAEMON_SOCKET: DEAD };
  const now = () => new Date('2026-12-01T00:00:00Z');
  for (const argv of [['doctor'], ['version'], ['fleet', 'alerts'], ['memory', 'show', 'mem_x'], ['task', 'list'], ['watch', 'wi_x', '--once']]) {
    const before = await runPf(['--json', ...argv], env, { cwd: dir, now });
    assert.doesNotThrow(() => JSON.parse(before.stdout || before.stderr), argv.join(' '));
    assert.deepEqual(await runPf([...argv, '--json'], env, { cwd: dir, now }), before, argv.join(' '));
  }
  const log = join(dir, 'run.log');
  const station = await fakeStation(() => ({ body: JSON.stringify({ id: '1', path: log, cwd: dir }) }));
  t.after(() => station.close());
  const print = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
  const ran = await runPf(['step', 'run', '--', process.execPath, '-e', print, 'x', '--json'],
    { ...env, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: station.sock }, { cwd: dir });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(readFileSync(log, 'utf8'), '["x","--json"]');
});

test('resume requires a single ticket or --host alone', async () => {
  for (const [args, said] of [[[], 'resume: expected exactly one work item id or --host'], [['wi_abc', 'wi_def'], 'resume: expected exactly one work item id or --host'],
    [['--host', 'wi_abc'], 'resume --host: takes no work item']] as const) {
    assert.deepEqual(await runPf(['resume', ...args], {}), { code: 1, stdout: '', stderr: `pf: ${said}\n` });
  }
});

test('a missing or unknown sub-command is told what there is', async () => {
  const run = 'run: expected start|show|evidence|check|decide|sync|publish|merge|stop|wrap|landings|known-red|release-object (see `pf help run`)';
  const file = 'create|edit|comment|show|dep|review|analysis|followup|note|release';
  for (const [args, said] of [[['run'], run], [['run', 'bogus'], run],
    [['file'], `file: expected ${file} (see \`pf help file\`)`], [['file', 'bogus'], `file: unknown action "bogus" (expected ${file})`]] as const) {
    assert.deepEqual(await runPf([...args], {}), { code: 1, stdout: '', stderr: `pf: ${said}\n` });
  }
});

test('task list refuses what it does not know', async () => {
  for (const rest of [['--status', 'x'], ['-json'], ['bogus']]) {
    assert.deepEqual(await runPf(['task', 'list', ...rest], {}), { code: 1, stdout: '', stderr: 'pf: task list: takes no arguments\n' });
  }
});

test('run: `pf` alone prints the usage the recording holds (exit 2); `pf help` the same on stdout', { timeout: 10_000 }, async () => {
  const rows = readFileSync(join(repoRoot, 'conformance', 'golden', 'cli-unit', 'TestUsageErrors.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const want = hostPauseExpectation(rows.find((r) => r.kind === 'run' && r.argv.length === 0)).stderr;
  assert.match(want, /^pf — polyforge client CLI\n/);
  assert.deepEqual(await runPf([], {}), { code: 2, stdout: '', stderr: want });
  assert.deepEqual(await runPf(['help'], {}), { code: 0, stdout: want, stderr: '' });
  assert.deepEqual(await runPf(['--bogus'], {}), { code: 2, stdout: '', stderr: 'flag provided but not defined: -bogus\n' + want });
  const ext = await runPf(['help', 'extensions'], {});
  assert.equal(ext.code, 0);
  assert.match(ext.stdout, /^Extension points — each documented in one docs\/extending\.md subsection:\n {2}repos\/<repo>\/AGENTS\.md \(else CLAUDE\.md\) {16}docs\/extending\.md › Per-repo rules\n/);
});

test('run: --profile is refused inside a step and inside a task (Go TestStepRefusesProfileFlag)', { timeout: 10_000 }, async () => {
  for (const env of [{ PF_WI_ID: 'wi_x' }, { PF_TASK_ID: 'task_x' }] as Record<string, string>[]) {
    const r = await runPf(['--profile', 'alpha', 'watch', 'wi_x', '--once'], { ...env, PF_DAEMON_ID: 'm-x' });
    assert.notEqual(r.code, 0);
    assert.ok(r.stderr.includes('DAEMON-403'), r.stderr);
  }
});
