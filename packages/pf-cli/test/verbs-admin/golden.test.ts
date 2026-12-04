// golden.test.ts — G1 for the admin verbs (polyforge#286 dev.29 C3) through
// CR's cli-unit replay (test/replay, cut-list applied): every recorded Go
// test whose runs reach msg, whoami, users, api-keys, machines, projects or
// backup, replayed against a bin/pf built from this tree.
//
// A run of one of these verbs must pass, with one allowance:
//   A1 — its one difference (a text line, or the --json envelope's detail)
//        starts at DAEMON-410's remedy, which names the station instead of
//        the deleted `pf daemon ensure` (C0
//        interface.md §2; C0's run.test.ts pins the whole TS text).
// A run of another lane's verb in the same Go test (file, submit, task…)
// may still wait for its lane ("not in this build of the TS pf yet").
// PF_C3_GOLDEN_REPORT=<file> writes the counts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaySuite } from '../replay/suite.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');

/** The C3 verbs. */
const VERBS = new Set(['msg', 'whoami', 'users', 'api-keys', 'machines', 'projects', 'backup']);

/** The lane's own groups (brief: G1) … */
const GROUPS = ['verbs_msg', 'verbs_msg_group', 'msg_contacts_e2e', 'w286_projects_members', 'projects_delete', 'w30_projects_verbs', 'w290_projects_list'];
/** … and the tests of other groups with runs of these verbs. */
const ALSO = [
  'TestAdminVerbsRequestShapes', 'TestMachinesHelpStatesAdminOnly', 'TestMachinesListForbidden', 'TestMachinesListJSONPassthrough',
  'TestMachinesListRequestShapeAndHumanRender', 'TestAihubFaceVerbExitCodeGoldens', 'TestStepRefusesOtherAihubVerbs',
  'TestW18MsgContactsReadTheRoutedCellsMapping', 'TestW291ContactsAndTasksListEveryCell', 'TestW291SharedCwdWithoutProjectIsRefused',
  'TestW350UnreadableIndexFailsBusinessClosed',
];

/** The verb of a run (past the global flags; `help <verb>` counts as the verb). */
function verbOf(argv: readonly string[]): string {
  let i = 0;
  while (i < argv.length && (argv[i] as string).startsWith('-')) i += ['--profile', '--server', '--config', '--socket', '--user'].includes(argv[i] as string) ? 2 : 1;
  const v = argv[i] ?? '';
  return v === 'help' ? (argv[i + 1] ?? '') : v;
}

const A1 = (p: string) =>
  /^(std(err|out) line \d+|stderr: envelope detail): first difference at offset \d+: want "…[^"]*(start or repair the daemon with `pf daemon ensure`|start it with `pf daemon ensure`)/.test(p) &&
  /got "…[^"]*(start or repair the station|start the station) \(the workstation launcher runs it\)/.test(p);

const dir = mkdtempSync(join(tmpdir(), 'c3-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('golden G1 (admin verbs): every replayed run of msg/whoami/users/api-keys/machines/projects/backup passes (A1 allowed)', { timeout: 300_000 }, async () => {
  const bin = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  const counts = { runs: 0, pass: 0, allowedA1: 0, otherLane: 0, skipped: 0, fail: 0 };
  const fails: string[] = [];
  for (const sel of [{ groups: GROUPS }, { only: ALSO }]) {
    const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, ...sel, cut: true, runTimeoutMs: 30_000, jobs: 4 });
    for (const t of rep.tests) {
      for (const r of t.runs) {
        counts.runs++;
        if (r.status === 'pass') counts.pass++;
        else if (r.status === 'skipped') counts.skipped++;
        else if (!VERBS.has(verbOf(r.argv)) && r.problems.some((p) => p.includes('not in this build of the TS pf yet'))) counts.otherLane++;
        else if (r.problems.length > 0 && r.problems.every(A1)) counts.allowedA1++;
        else {
          counts.fail++;
          fails.push(`${r.test} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.join('\n  ')}`);
        }
      }
    }
  }
  if (process.env.PF_C3_GOLDEN_REPORT) writeFileSync(process.env.PF_C3_GOLDEN_REPORT, JSON.stringify(counts, null, 2) + '\n');
  assert.equal(fails.length, 0, fails.slice(0, 6).join('\n\n'));
  assert.ok(counts.pass >= 145, JSON.stringify(counts));
});
