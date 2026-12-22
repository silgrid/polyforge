import assert from 'node:assert/strict';
import test from 'node:test';
import { configFile } from '@polyforge/settings';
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

test('workflow listing keeps the mapped projects when the station cannot supply a lane root', async t => {
  const st = await fakeStation(() => ({ body: '{}' }));
  t.after(() => st.close());
  const ws = dirname(st.sock);
  const cfg = join(ws, 'host.toml');
  const file = configFile(cfg);
  const hub = { hub: 'default' };
  const key = { workspace: ws };
  await file.update(hub, { server: 'https://demo.invalid' }, file.read(hub));
  await file.update(key, { name: 'test', project: { demo: hub } }, file.read(key));
  for (const reachable of [true, false]) {
    const env = { PF_DAEMON_SOCKET: reachable ? st.sock : join(ws, 'offline.sock'), PF_PROFILE: 'default' };
    const r = await runPf(['--config', cfg, 'workflows', '--cwd', ws], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    const listing = JSON.parse(r.stdout);
    assert.equal(listing.daemon_reachable, reachable);
    assert.match(listing.reason, reachable ? /no workflows dir/ : /not reachable/);
    assert.equal(listing.format, 1);
    assert.equal(listing.workspace, ws);
    assert.deepEqual(listing.projects, ['demo']);
    assert.deepEqual(listing.lanes, []);
    const show = await runPf(['--config', cfg, 'workflows', 'show', 'demo'], env);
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
  for (const lane of ['demo', './demo']) {
    for (const cwd of ['missing', st.sock]) await reject([lane, '--cwd', cwd], `--cwd ${cwd} is not a directory`);
  }
  for (const lane of ['./missing', '.missing', st.sock]) await reject([lane], `${lane} is not a lane directory`);
  for (const args of [[], ['a', 'b']]) await reject(args, `name one lane (a lane name or a lane directory), got ${args.length} argument(s)`);
  await reject(['demo', '--workspace', '.'], '--workspace belongs to another `pf workflows` subcommand (see `pf help workflows`)');
});
