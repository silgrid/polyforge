import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname, join } from 'node:path';
import { fakeStation, runPf } from '../verbs-step/station.ts';
import { verbs as msgVerbs } from '../../src/verbs/msg/index.ts';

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

test('agent start help prints the verb usage without contacting the station', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  for (const flag of ['-h', '--help']) {
    assert.deepEqual(await runPf(['agent', 'start', flag], { PF_DAEMON_SOCKET: st.sock }), {
      code: 0, stdout: `${msgVerbs.agent.usage}\n`, stderr: '',
    });
  }
  assert.deepEqual(st.seen, []);
});

test('workflow listing says why it has no lanes when the station cannot supply the lane directories', async t => {
  let status = '{}';
  const st = await fakeStation(() => ({ body: status }));
  t.after(() => st.close());
  for (const [reachable, body] of [[true, '{}'], [true, '{"workflows_dir":"/lanes"}'], [false, '']] as const) {
    status = body;
    const env = { PF_DAEMON_SOCKET: reachable ? st.sock : join(dirname(st.sock), 'offline.sock'), PF_PROFILE: 'default' };
    const r = await runPf(['workflows'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    const { reason, ...listing } = JSON.parse(r.stdout);
    assert.deepEqual(listing, { format: 1, lanes: [], daemon_reachable: reachable });
    assert.match(reason, reachable ? /no workflows dir/ : /not reachable/);
    const show = await runPf(['workflows', 'show', 'demo'], env);
    assert.equal(show.code, 1);
    assert.match(show.stderr, /no lane set/);
  }
});

test('workflow show rejects invalid directories and arguments before resolving any lane set', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const reject = async (args: string[], reason: string) => {
    const r = await runPf(['workflows', 'show', ...args], { PF_DAEMON_SOCKET: st.sock }, { cwd: dirname(st.sock) });
    assert.deepEqual(r, { code: 1, stdout: '', stderr: `pf: workflows show: ${reason}\n` });
    assert.deepEqual(st.seen, []);
  };
  for (const lane of ['./missing', '.missing', st.sock]) await reject([lane], `${lane} is not a lane directory`);
  for (const args of [[], ['a', 'b']]) await reject(args, `name one lane (a lane name or a lane directory), got ${args.length} argument(s)`);
});
