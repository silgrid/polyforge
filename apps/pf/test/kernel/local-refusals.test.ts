import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname } from 'node:path';
import { fakeStation, runPf } from '../verbs-step/station.ts';

test('handoff help lists the current flags without reading the report or contacting the station', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.sock, PF_WI_ID: 'w', PF_DAEMON_ID: 'm' };
  const stderr = 'Usage of pf step handoff:\n  -body string\n    \tthe handoff body: @file (or - for stdin)\n' +
    '  -status string\n    \tdone | fail | ask\npf: flag: help requested\n';
  for (const flag of ['-h', '--help']) {
    for (const args of [[flag], ['--body', '@missing', flag]]) {
      assert.deepEqual(await runPf(['step', 'handoff', ...args], env), { code: 1, stdout: '', stderr });
    }
    assert.deepEqual(await runPf(['step', 'handoff', flag], { PF_DAEMON_SOCKET: st.sock }), { code: 1, stdout: '', stderr });
  }
  assert.deepEqual(st.seen, []);
});

test('workflow show rejects invalid directories and arguments before resolving any lane set', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const reject = async (args: string[], reason: string) => {
    const r = await runPf(['workflows', 'show', ...args], { PF_DAEMON_SOCKET: st.sock }, { cwd: dirname(st.sock) });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: `pf: workflows show: ${reason}\n` });
    assert.deepEqual(st.seen, []);
  };
  for (const lane of ['demo', './demo']) {
    for (const cwd of ['missing', st.sock]) await reject([lane, '--cwd', cwd], `--cwd ${cwd} is not a directory`);
  }
  for (const lane of ['./missing', '.missing', st.sock]) await reject([lane], `${lane} is not a lane directory`);
  for (const args of [[], ['a', 'b']]) await reject(args, `name one lane (a lane name or a lane directory), got ${args.length} argument(s)`);
  await reject(['demo', '--workspace', '.'], '--workspace belongs to another `pf workflows` subcommand (see `pf help workflows`)');
});
