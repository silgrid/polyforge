// run.test.ts — the kernel's own red/green slices (TS-SPLIT §4 C0): with
// the station socket missing a business call answers the DAEMON-410
// envelope (station wording, interface.md §2); inside a step every
// non-step verb is refused before any wire call; a task's verbs, --profile
// in a step, the version face.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envelopeLine } from '../../../../packages/contract/index.ts';
import { commands, versionJSON, VerbMissingError } from '../../src/kernel/index.ts';
import { probeTable } from './probes.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot, runPf } from './helpers.ts';
import { hostPauseExpectation } from '../replay/host-pause-expectations.ts';

const STEP = { PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: '/nonexistent/polyforge.sock' };
const stepRefused = (verb: string) =>
  `pf ${verb} refused inside a workflow step: step agents hold no aihub access — a step's one entry is \`pf step\` (\`pf step recall\`, \`pf step memory show\`, \`pf step remember\`, \`pf step hub\`), which the daemon mediates (step mode: PF_WI_ID=wi_st and PF_DAEMON_ID=m-test are set — unset both if this is not a workflow step)`;

test('run: the station socket missing → the DAEMON-410 envelope under --json, exit 1, nothing sent', { timeout: 10_000 }, async () => {
  const r = await runPf(['--json', 'pause', 'wi_x'], { PF_DAEMON_SOCKET: '/nonexistent/polyforge.sock' }, { table: probeTable });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.equal(
    r.stderr,
    envelopeLine({
      code: 'DAEMON-410',
      detail: `the Host's effective workspace index could not be read (GET /profiles: Get "http://daemon/profiles": dial unix /nonexistent/polyforge.sock: connect: no such file or directory), so this command's Cell is unknown and nothing was sent — start or repair the station (the host's service manager runs it) and retry, or name the Cell with --profile; local commands (pf config, pf doctor, pf init) work without it`,
    }),
  );
  // --profile skips the index: the /aihub proxy's own dial failure is the DAEMON-410
  const p = await runPf(['--profile', 'alpha', 'cancel', 'wi_x'], { PF_DAEMON_SOCKET: '/nonexistent/polyforge.sock' }, { table: probeTable });
  assert.equal(p.code, 1);
  assert.equal(p.stderr, "pf: DAEMON-410: the daemon does not answer (dial unix /nonexistent/polyforge.sock: connect: no such file or directory): AIHub business goes through the daemon's Cell connection and never dials a Hub directly — start the station (the host's service manager runs it); local commands (pf config, pf doctor, pf init) work without it\n");
});

test('run: inside a step every data/management verb, doctor, and --profile are refused before any wire call', { timeout: 10_000 }, async () => {
  for (const argv of [['recall', '--project', 'polyforge', 'x'], ['file', 'create', '--goal', 'g'], ['users', 'list'], ['doctor'], ['config', 'get', 'server']]) {
    const r = await runPf(argv, STEP);
    assert.deepEqual(r, { code: 1, stdout: '', stderr: `pf: DAEMON-403: ${stepRefused(argv[0]!)}\n` }, argv.join(' '));
  }
  const j = await runPf(['--json', 'queue'], STEP);
  assert.deepEqual(j, { code: 1, stdout: '', stderr: envelopeLine({ code: 'DAEMON-403', detail: stepRefused('queue') }) });
  const p = await runPf(['--profile', 'alpha', 'version'], STEP);
  assert.deepEqual(p, { code: 1, stdout: '', stderr: 'pf: DAEMON-403: --profile alpha refused inside a workflow step or task: an agent acts only within its owning Cell, which the daemon resolves from its own records\n' });
  // one marker alone is not a step
  const one = await runPf(['users', 'list'], { PF_WI_ID: 'wi_st', PF_DAEMON_ID: '' });
  assert.notEqual(one.stderr.includes('refused inside a workflow step'), true);
});

test('run: a task agent runs its reads, `task queue` and `task analysis-write` only', { timeout: 10_000 }, async () => {
  const env = { PF_TASK_ID: 'task_1', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: '/nonexistent/polyforge.sock' };
  const r = await runPf(['file', 'show', 'wi_x'], env);
  assert.deepEqual(r, {
    code: 1,
    stdout: '',
    stderr: 'pf: DAEMON-403: pf file show wi_x refused inside a task agent: a task reads memories (`pf recall`, `pf memory show`), watch snapshots (`pf watch <wi> --once`), its project\'s work items (`pf task queue`) and, for a running analysis task, writes its own draft (`pf task analysis-write`) only (PF_TASK_ID=task_1 is set — unset it if this is not a task)\n',
  });
  // task queue passes the guard and goes to the station (here: no socket)
  const q = await runPf(['task', 'queue'], env);
  assert.equal(q.code, 1);
  assert.ok(!q.stderr.includes('refused inside a task agent'), q.stderr);
  const l = await runPf(['task', 'list'], env);
  assert.match(l.stderr, /refused inside a task agent/);
  const v = await runPf(['version'], env);
  assert.deepEqual(v, { code: 0, stdout: 'dev\n', stderr: '' });
});

test('run: the version face (--version, version, --json, arity)', { timeout: 10_000 }, async () => {
  assert.deepEqual(await runPf(['--version'], {}), { code: 0, stdout: 'dev\n', stderr: '' });
  assert.deepEqual(await runPf(['--json', '--version'], {}), { code: 0, stdout: versionJSON() + '\n', stderr: '' });
  assert.deepEqual(await runPf(['--json', 'version'], {}), { code: 0, stdout: '{"version":"dev","capabilities":["cells-v1","config-host-cell-v1"],"contract":{"min":1,"max":2}}\n', stderr: '' });
  assert.deepEqual(await runPf(['version', 'x', 'y'], {}), { code: 1, stdout: '', stderr: 'pf: version: unexpected arguments [x y]\n' });
});

test('run: a verb whose lane has not landed answers exit 2, naming the verb', { timeout: 10_000 }, async (t) => {
  // the first verb of the table whose module is not in this tree (the verb lanes land one by one; none left = skip)
  let missing = '';
  for (const c of commands) {
    try {
      await c.load();
    } catch (e) {
      if (e instanceof VerbMissingError) {
        missing = c.name;
        break;
      }
    }
  }
  if (missing === '') {
    t.skip('every verb lane has landed');
    return;
  }
  const r = await runPf([missing], { PF_DAEMON_SOCKET: '/nonexistent/polyforge.sock' });
  assert.deepEqual(r, { code: 2, stdout: '', stderr: `pf: ${missing}: not in this build of the TS pf yet\n` });
});

test('resume requires a single ticket or --host alone', async () => {
  for (const args of [[], ['--host', 'wi_abc'], ['wi_abc', 'wi_def']]) {
    assert.deepEqual(await runPf(['resume', ...args], {}), {
      code: 1, stdout: '', stderr: 'pf: resume: expected --host without a work item\n',
    });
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
