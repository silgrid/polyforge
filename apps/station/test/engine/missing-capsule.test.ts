import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ownerAnswers, type Connection } from '@polyforge/execution';
import { formatLane } from '@polyforge/workflow/host';
import { readConfig } from '@polyforge/settings/host';
import { recordingHub, udsCall } from '../../../../test/ts/hub.mts';
import { parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';
import { letGo } from './let-go.ts';

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'recover-brief-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const factory = join(root, 'lanes'), remote = join(root, 'remote');
  const index = join(root, 'data/cells/default/capsules'), capsules = join(root, 'capsules');
  const brief = join(factory, 'sample', 'work.md');
  mkdirSync(join(factory, 'sample'), { recursive: true });
  writeFileSync(join(factory, 'sample', 'LANE.md'), formatLane({ format: 1, lane: 'sample', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'body'));
  writeFileSync(brief, 'step');
  writeFileSync(join(factory, 'sample', 'AGENT.md'), '---\naccess: look\n---\n');
  const tickets = ['wi_first', 'wi_other'];
  for (const wi of tickets) execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', join(remote, `${wi}.git`)]);
  const pins = new Map<string, unknown>();
  const ended: string[] = [];
  const aihub = { claimed: undefined as undefined | (() => Promise<void>), stale: false, held: false, down: false };
  const hub = await recordingHub(t, async ({ uri, body }) => {
    const json = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
    const id = tickets.find(wi => uri.includes(wi));
    if (!id) return json({ items: [], machines: [] });
    const seq = tickets.indexOf(id) + 1;
    const item = () => ({ id, seq, slug: `demo#${seq}`, status: 'ready', project: 'demo', bundle_name: 'sample', goal: 'test', lane_pin: pins.get(id) });
    if (uri.endsWith('/claim')) {
      if (aihub.down) return { status: 500, body: '{}' };
      if (aihub.held) return { status: 409, body: JSON.stringify({ code: 'CORE-409', detail: 'held by another host', extra: { reason: 'CLAIM_HELD' } }) };
      pins.set(id, JSON.parse(body.toString()).lane_pin);
      await aihub.claimed?.();
      return json({ claim: { repos: [] }, work_item: item() });
    }
    if (uri.endsWith('/session-verify')) return json({ matches: true, status: 'running' });
    if (uri.endsWith('/session-end')) {
      const { status, note } = JSON.parse(body.toString());
      ended.push(`${id} ${status} ${note}`);
      if (aihub.stale) return { status: 403, body: JSON.stringify({ code: 'CORE-403', detail: 'not the holder', extra: { reason: 'STALE_SESSION' } }) };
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
  return { tickets, index, capsules, brief, pins, ended, start, aihub, remote, socket: join(root, 'station.sock') };
}
const user = { kind: 'user' } as const;

for (const lost of ['work.md', 'AGENT.md']) test(`losing the frozen ${lost} isolates just its holder before replay and reclaim checks the original pin`, async t => {
  const { tickets, index, capsules, brief, pins, ended, start } = await fixture(t);
  const initial = await start();
  try {
    for (const wi of tickets) await initial.services.hub('default').tools.call({ kind: 'user' }, '/run/start', { wi });
  } finally { await initial.close(); }
  const missing = join(capsules, 'demo-1/lane', lost);
  writeFileSync(join(capsules, 'demo-1/artifacts/work.txt'), 'not yet pushed');
  const frozen = readFileSync(missing, 'utf8');
  rmSync(missing);
  const restarted = await start();
  try {
    const { guard, tools } = restarted.services.hub('default');
    assert.deepEqual(guard.list().map(run => run.wi), ['wi_other']);
    assert.equal(ended.length, 1);
    assert.match(ended[0]!, /^wi_first parked /);
    assert.match(ended[0]!, lost === 'AGENT.md' ? /lane_pin hash 不匹配：sample/ : /lane\/work\.md/);
    assert.ok(!existsSync(join(index, '.claims/wi_first')));
    const aside = readdirSync(capsules).find(name => /^demo-1\.quarantined\.\d+$/.test(name));
    assert.ok(aside && lstatSync(join(capsules, aside)).isDirectory() && existsSync(join(capsules, aside, 'ledger.jsonl')));
    assert.ok(!existsSync(join(capsules, 'demo-1')) && !readdirSync(index).includes('wi_first'));
    const reclaim = () => tools.call({ kind: 'user' }, '/run/start', { wi: 'wi_first' });
    writeFileSync(brief, 'changed');
    await reclaim();
    assert.equal(readFileSync(missing, 'utf8'), frozen);
    assert.equal(readFileSync(join(capsules, 'demo-1/artifacts/work.txt'), 'utf8'), 'not yet pushed');
    assert.deepEqual(guard.get('wi_first').lane.lane_pin, pins.get('wi_first'));
  } finally { await restarted.close(); }
});

test('a started ticket works in the workspace, found by its id through a link; a restart goes on with it and with one in the data directory', async t => {
  const { index, capsules, start } = await fixture(t);
  const initial = await start();
  try {
    const { tools } = initial.services.hub('default');
    for (const wi of ['wi_first', 'wi_other']) await tools.call(user, '/run/start', { wi });
  } finally { await initial.close(); }
  for (const [wi, name] of [['wi_first', 'demo-1'], ['wi_other', 'demo-2']] as const) {
    const dir = join(capsules, name);
    assert.equal(readlinkSync(join(index, wi)), dir);
    assert.deepEqual(['capsule.json', 'lane/work.md', 'ledger.jsonl', 'artifacts'].filter(path => !existsSync(join(dir, path))), []);
    assert.equal(JSON.parse(readFileSync(join(dir, 'capsule.json'), 'utf8')).bundle_name, 'sample');
  }
  rmSync(join(index, 'wi_other'));
  renameSync(join(capsules, 'demo-2'), join(index, 'wi_other'));
  const restarted = await start();
  try {
    const { guard } = restarted.services.hub('default');
    assert.deepEqual(guard.list().map(run => [run.wi, run.status]).sort(), [['wi_first', 'active'], ['wi_other', 'active']]);
    assert.ok(lstatSync(join(index, 'wi_other')).isDirectory());
    assert.deepEqual(readdirSync(capsules), ['demo-1']);
  } finally { await restarted.close(); }
});

test('a capsule whose directory is gone parks only its own ticket and names that directory; the ticket starts again in a new one', async t => {
  const { index, capsules, ended, start } = await fixture(t), dir = join(capsules, 'demo-1');
  const initial = await start();
  try {
    for (const wi of ['wi_first', 'wi_other']) await initial.services.hub('default').tools.call(user, '/run/start', { wi });
  } finally { await initial.close(); }
  rmSync(dir, { recursive: true });
  const restarted = await start();
  try {
    const { guard, tools } = restarted.services.hub('default');
    assert.deepEqual(guard.list().map(run => run.wi), ['wi_other']);
    assert.deepEqual(ended, [`wi_first parked capsule missing: ${dir}`]);
    assert.equal(lstatSync(join(index, 'wi_first'), { throwIfNoEntry: false }), undefined);
    await tools.call(user, '/run/start', { wi: 'wi_first' });
    assert.equal(readlinkSync(join(index, 'wi_first')), dir);
    assert.ok(existsSync(join(dir, 'ledger.jsonl')));
  } finally { await restarted.close(); }
});

test('a ticket submitted again after its claim was released keeps its directory, and the former scene stays beside it', async t => {
  const { index, capsules, start } = await fixture(t), dir = join(capsules, 'demo-1'), wi = 'wi_first';
  const station = await start();
  try {
    const connection = station.services.hub('default') as Connection, { guard, tools } = connection;
    const { step, round } = await tools.call(user, '/run/start', { wi }) as { step: string; round: number };
    writeFileSync(join(dir, 'artifacts/former.txt'), 'former');
    await tools.call(user, '/run/decide', { wi, action: 'park', why: 'engine: disk full', question: 'Is there room?', expect: { step, round } });
    await letGo(connection, wi);
    assert.equal((await connection.submit(wi)).capsule_path, dir);
    const aside = readdirSync(capsules).find(name => /^demo-1\.quarantined\.\d+$/.test(name));
    assert.ok(aside, readdirSync(capsules).join());
    assert.equal(readFileSync(join(capsules, aside, 'artifacts/former.txt'), 'utf8'), 'former');
    assert.ok(existsSync(join(capsules, aside, 'ledger.jsonl')) && existsSync(join(capsules, aside, 'capsule.json')));
    await tools.call(user, '/run/start', { wi });
    assert.equal(guard.get(wi).status, 'active');
    assert.equal(readlinkSync(join(index, wi)), dir);
    assert.equal(JSON.parse(readFileSync(join(dir, 'capsule.json'), 'utf8')).work_item_id, wi);
    assert.deepEqual(readdirSync(capsules).sort(), ['demo-1', aside]);
  } finally { await station.close(); }
});

test("an owner's answer kept before its ticket has run here makes the capsule the run then uses", async t => {
  const { index, capsules, start } = await fixture(t), dir = join(capsules, 'demo-1'), wi = 'wi_first';
  const station = await start();
  try {
    const scope = { hub: 'default', project: 'demo' };
    await station.services.replyOwnerAnswer({ scope, text: 'go on',
      mail: { id: 'asked', from: 'butler:default/demo', to: 'owner', text: '?', at: new Date().toISOString(), read: false, ref: { wi } } });
    assert.equal(readlinkSync(join(index, wi)), dir);
    assert.deepEqual(ownerAnswers(index, wi).map(answer => answer.text), ['go on']);
    await station.services.hub('default').tools.call(user, '/run/start', { wi });
    assert.ok(existsSync(join(dir, 'ledger.jsonl')) && existsSync(join(dir, 'owner-answers.jsonl')));
  } finally { await station.close(); }
});

test('a directory an earlier engine left for the same ticket is untouched by a submit and a run, which take the next name', async t => {
  const { index, capsules, start } = await fixture(t), old = join(capsules, 'demo-1'), wi = 'wi_first';
  for (const [file, text] of Object.entries({ 'capsule.json': JSON.stringify({ work_item_id: wi, project: 'demo' }),
    'repos/app/unpushed.txt': 'work', 'repos/lanes/x/.git': 'gitdir: /elsewhere', 'artifacts/plan.md': 'plan', 'lane/LANE.md': 'old', 'ledger.jsonl': '' })) {
    mkdirSync(dirname(join(old, file)), { recursive: true });
    writeFileSync(join(old, file), text);
  }
  const scene = () => readdirSync(old, { recursive: true, withFileTypes: true }).map(e => join(e.parentPath, e.name)).sort()
    .map(path => { const s = lstatSync(path); return [path, s.ino, s.mtimeMs, s.isFile() ? readFileSync(path, 'utf8') : '']; });
  const before = scene();
  const station = await start();
  try {
    const connection = station.services.hub('default') as Connection, dir = join(capsules, 'demo-1-2');
    assert.equal((await connection.submit(wi)).capsule_path, dir);
    await connection.tools.call(user, '/run/start', { wi });
    assert.equal(readlinkSync(join(index, wi)), dir);
    assert.ok(existsSync(join(dir, 'ledger.jsonl')));
  } finally { await station.close(); }
  assert.deepEqual(scene(), before);
});

async function claimedWithLetter(t: TestContext, opens = false) {
  const host = await fixture(t), wi = 'wi_first', station = await host.start();
  host.aihub.claimed = async () => {
    await station.services.office.receive('default', { queries: [], messages: [{ id: 'msg_early', seq: 1, conversation_id: 'conv_1', to_agent: `butler:${wi}`,
      from_agent: 'agent:0faf1898-ea66-41bb-8a09-6fa48381bdee', sender_id: 'usr_2', sender_name: '王五', text: '在吗', created_at: new Date().toISOString() }] });
  };
  if (!opens) rmSync(join(host.remote, `${wi}.git`), { recursive: true });
  try {
    const started = station.services.hub('default').tools.call(user, '/run/start', { wi });
    await (opens ? started : assert.rejects(started));
    assert.ok(existsSync(join(host.index, '.claims', wi)));
  }
  catch (error) { await station.close(); throw error; }
  return { ...host, wi, station };
}

test('cancelling a ticket claimed here before its run opened tells the owner of the letters its butler never got', async t => {
  const { index, socket, wi, station } = await claimedWithLetter(t);
  try {
    assert.equal((await udsCall(socket, 'POST', `/jobs/${wi}/cancel`, { 'content-type': 'application/json' }, '{}')).status, 200);
    assert.ok(!existsSync(join(index, '.claims', wi)));
    assert.deepEqual((await station.services.mailbox.local({ kind: 'user' }).inbox()).map(row => [row.id, row.notice, row.workItem]), [['failure:msg_early', true, wi]]);
  } finally { await station.close(); }
});

for (const how of ['parked', 'held elsewhere', 'given up before the crash', 'refused when claimed again'] as const) {
  test(`a claim let go before its run opened here (${how}) tells the owner of the letters its butler never got`, async t => {
    const { index, ended, start, aihub, wi, station: initial } = await claimedWithLetter(t);
    await initial.close();
    aihub.stale = how === 'held elsewhere';
    aihub.held = how === 'refused when claimed again';
    if (how === 'given up before the crash') {
      const events = join(dirname(index), 'events');
      mkdirSync(events, { recursive: true });
      writeFileSync(join(events, `${wi}.release.json`), JSON.stringify({ at: new Date().toISOString(), kind: 'session_released', work_item: wi, seq: 1 }));
      rmSync(join(index, wi));
    } else if (!aihub.held) rmSync(join(index, wi, 'lane/LANE.md'));
    const restarted = await start();
    try {
      await t.waitFor(() => assert.ok(!existsSync(join(index, '.claims', wi))), { timeout: 20_000 });
      assert.equal(ended.length, how === 'parked' || aihub.stale ? 1 : 0);
      const { mailbox } = restarted.services;
      await t.waitFor(() => assert.equal(mailbox.notices('failure:').length, 1), { timeout: 20_000 });
      assert.deepEqual((await mailbox.local({ kind: 'user' }).inbox()).map(row => [row.id, row.notice, row.workItem, row.text]), [['failure:msg_early', true, wi,
        '别处的来信没能送进会话：这张工单在此主机上启动失败；它再在这里运行时，信会交给启动智能体']]);
      assert.deepEqual(mailbox.pending(['butler:default/demo']), []);
    } finally { await restarted.close(); }
  });
}

for (const how of ['parked', 'refused when claimed again'] as const) {
  test(`a claim let go after its run opened here (${how}) leaves the letters waiting for the ticket and tells nobody`, async t => {
    const { index, ended, start, aihub, wi, station: initial } = await claimedWithLetter(t, true);
    let station = initial;
    const { tools } = initial.services.hub('default');
    const claimed = () => existsSync(join(index, '.claims', wi));
    try {
      if (how === 'parked') {
        await initial.close();
        rmSync(join(index, wi, 'lane/LANE.md'));
        station = await start();
        assert.equal(ended.length, 1);
      } else {
        const { step, round } = initial.services.hub('default').guard.get(wi);
        await tools.call(user, '/run/decide', { wi, action: 'park', why: 'replan: acceptance changed', question: 'Replan?', expect: { step, round } });
        aihub.down = true;
        await assert.rejects(tools.call(user, '/run/start', { wi }));
        assert.ok(claimed(), 'no answer keeps the claim for the next try');
        aihub.down = false;
        aihub.held = true;
        await assert.rejects(tools.call(user, '/run/start', { wi }));
      }
      assert.ok(!claimed());
      const { mailbox } = station.services;
      assert.deepEqual(mailbox.notices('failure:'), []);
      assert.deepEqual(mailbox.pending().map(({ message }) => message.id), ['msg_early']);
    } finally { await station.close(); }
  });
}
