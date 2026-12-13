import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatLane } from '@polyforge/workflow';
import { readConfig } from '@polyforge/settings/service';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';

test('losing a frozen brief isolates just its holder before replay and reclaim checks the original pin', async t => {
  const root = mkdtempSync(join(tmpdir(), 'recover-brief-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const factory = join(root, 'lanes'), remote = join(root, 'remote');
  const capsules = join(root, 'data/cells/default/capsules');
  const brief = join(factory, 'sample', 'work.md');
  mkdirSync(join(factory, 'sample'), { recursive: true });
  writeFileSync(join(factory, 'sample', 'LANE.md'), formatLane({ format: 1, lane: 'sample', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'body'));
  writeFileSync(brief, 'step');
  const tickets = ['wi_first', 'wi_other'];
  for (const wi of tickets) execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', join(remote, `${wi}.git`)]);
  const pins = new Map<string, unknown>();
  const ended: string[] = [];
  const hub = await recordingHub(t, ({ uri, body }) => {
    const json = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
    const id = tickets.find(wi => uri.includes(wi));
    if (!id) return json({ items: [], machines: [] });
    const item = () => ({ id, status: 'ready', project: 'demo', bundle_name: 'sample', goal: 'test', lane_pin: pins.get(id) });
    if (uri.endsWith('/claim')) {
      pins.set(id, JSON.parse(body.toString()).lane_pin);
      return json({ claim: { repos: [] }, work_item: item() });
    }
    if (uri.endsWith('/session-verify')) return json({ matches: true, status: 'running' });
    if (uri.endsWith('/session-end')) {
      const { status, note } = JSON.parse(body.toString());
      ended.push(`${id} ${status} ${note}`);
      return json({});
    }
    return json(item());
  });
  const config = join(root, 'config.toml');
  writeFileSync(config, `[hub.default]\nserver = "${hub.url}"\napi_key = "fixture"\n[workspace."${root}"]\nname = "ws"\nproject.demo.hub = "default"\n`, { mode: 0o600 });
  const start = async () => {
    const launch = parseEngineArgs(['--config', config, '--workflows-dir', factory, '--data-dir', join(root, 'data'), '--socket', join(root, 'station.sock'),
      '--machine-id', 'fixture', '--git-remote-base', remote, '--heartbeat-every', '0']);
    const station = production(readConfig({ PF_STATION_STATE: join(root, 'state'), PF_STATION_PASSWORD: 'fixture',
      PF_STATION_ORIGIN: 'https://host.test', PF_STATION_WORKSPACE: root }), launch,
      { env: { HOME: root, PATH: process.env.PATH }, home: root, cwd: root, log() {} });
    await station.start();
    return station;
  };
  const initial = await start();
  try {
    for (const wi of tickets) await initial.services.hub('default').tools.call({ kind: 'user' }, '/run/start', { wi });
  } finally { await initial.close(); }
  const missing = join(capsules, 'wi_first/lane/work.md');
  writeFileSync(join(capsules, 'wi_first/artifacts/work.txt'), 'not yet pushed');
  rmSync(missing);
  const restarted = await start();
  try {
    const { guard, tools } = restarted.services.hub('default');
    assert.deepEqual(guard.list().map(run => run.wi), ['wi_other']);
    assert.equal(ended.length, 1);
    assert.match(ended[0]!, /^wi_first parked /);
    assert.ok(ended[0]!.includes(missing));
    assert.ok(!existsSync(join(capsules, '.claims/wi_first')));
    assert.ok(readdirSync(capsules).some(name => name.startsWith('wi_first.quarantined.')));
    const reclaim = () => tools.call({ kind: 'user' }, '/run/start', { wi: 'wi_first' });
    writeFileSync(brief, 'changed');
    await assert.rejects(reclaim(), /lane_pin hash/);
    writeFileSync(brief, 'step');
    await reclaim();
    assert.equal(readFileSync(missing, 'utf8'), 'step');
    assert.equal(readFileSync(join(capsules, 'wi_first/artifacts/work.txt'), 'utf8'), 'not yet pushed');
    assert.deepEqual(guard.get('wi_first').lane.lane_pin, pins.get('wi_first'));
  } finally { await restarted.close(); }
});
