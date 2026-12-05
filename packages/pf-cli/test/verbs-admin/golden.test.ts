// golden.test.ts — G1 for the admin verbs (polyforge#286 dev.29 C3) through
// CR's cli-unit replay (test/replay): every recorded test whose runs reach
// msg, whoami, users, api-keys, machines, projects or backup, replayed
// against a bin/pf built from this tree. The recording is the TS pf's own
// (re-recorded in dev.30, test/replay/record.ts): every run must pass as
// recorded. PF_C3_GOLDEN_REPORT=<file> writes the counts.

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

const dir = mkdtempSync(join(tmpdir(), 'c3-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('golden G1 (admin verbs): every replayed run of msg/whoami/users/api-keys/machines/projects/backup passes', { timeout: 300_000 }, async () => {
  const bin = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  const counts = { runs: 0, pass: 0, mine: 0, skipped: 0, fail: 0 };
  const fails: string[] = [];
  for (const sel of [{ groups: GROUPS }, { only: ALSO }]) {
    const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, ...sel, runTimeoutMs: 30_000, jobs: 4 });
    for (const t of rep.tests) {
      for (const r of t.runs) {
        counts.runs++;
        if (VERBS.has(verbOf(r.argv))) counts.mine++;
        if (r.status === 'pass') counts.pass++;
        else if (r.status === 'skipped') counts.skipped++;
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
