// carries: packages/execution/src/butler.ts apps/station/src/production.ts packages/messaging/src/post-office.ts apps/station/src/faces/host.ts
// The host's real start order (production().start()) with a scripted Pi and AIHub: the station's own pf refuses until
// every connection started, and a ticket butler can get its first input before that.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { readConfig } from '@polyforge/settings/service';
import { formatLane } from '@polyforge/workflow';
import { recordingHub, type HubReply } from '../../../../test/ts/hub.mts';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';

const fakePi = new URL('../../../../test/fixtures/butler/fake-pi.mjs', import.meta.url);
// Records each input; while `hold` exists its turn stays open, so the next letter waits in the mailbox.
const brain = `import { appendFileSync, existsSync } from 'node:fs';
const at = process.env.FAKE_BUTLER_CONTROL;
export const guard = () => {};
export const createBrain = () => ({ stop() {}, tokens: () => 0, prompt(text) {
  appendFileSync(at + '/inputs.jsonl', JSON.stringify(text) + '\\n');
  while (existsSync(at + '/hold')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  return 'ok';
} });
`;
const projects = ['one', 'two', 'three'];
const tickets = projects.map(project => `wi_${project}`);
const replaced = /^手册已更新：以下面这份为准，前文里的旧手册作废。/;

/** A host with three projects of one ready ticket each, a scripted Pi and AIHub; `claimed` runs while a ticket's claim is answered. */
async function rig(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'butler-start-'));
  later(t, () => rmSync(root, { recursive: true, force: true }));
  const control = join(root, 'control'), factory = join(root, 'lanes'), hold = join(control, 'hold');
  for (const dir of [control, join(factory, 'sample'), join(factory, '_butler'), join(root, 'ws'), join(root, 'ws2')]) mkdirSync(dir, { recursive: true });
  copyFileSync(fakePi, join(root, 'fake-pi.mjs'));
  chmodSync(join(root, 'fake-pi.mjs'), 0o755);
  writeFileSync(join(root, 'brain.mjs'), brain);
  const env = { FAKE_BUTLER_CONTROL: control, PF_STATION_PI: join(root, 'fake-pi.mjs') };
  const old = Object.keys(env).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  later(t, () => { for (const [name, value] of old) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  for (const part of ['ticket', 'common']) writeFileSync(join(factory, '_butler', `${part}.md`), part.toUpperCase());
  writeFileSync(join(factory, 'sample', 'LANE.md'), formatLane({ format: 1, lane: 'sample', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'body'));
  writeFileSync(join(factory, 'sample', 'work.md'), 'step');
  for (const wi of tickets) execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', join(root, 'remote', `${wi}.git`)]);
  const pins = new Map<string, unknown>();
  const aihub = { book: 'PROJECT-V1', silent: false, otherMs: 0, claimed: undefined as undefined | ((wi: string) => Promise<void>),
    agents: undefined as undefined | HubReply };
  const json = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
  const hub = await recordingHub(t, async ({ uri, body }) => {
    if (uri.includes('/memories')) {
      if (aihub.silent) return undefined;
      return uri.includes('format=content') ? { status: 200, body: aihub.book } : json({ items: [{ id: 'mem_book' }] });
    }
    if (uri.startsWith('/api/v1/agents') && aihub.agents) return aihub.agents;
    if (uri === '/api/v1/me') return json({ id: 'usr_me' });
    const id = tickets.find(wi => uri.includes(wi));
    if (!id) return json({ items: [], machines: [] });
    const item = () => ({ id, status: 'ready', project: id.slice(3), bundle_name: 'sample', goal: 'test', lane_pin: pins.get(id) });
    if (uri.endsWith('/claim')) {
      pins.set(id, JSON.parse(body.toString()).lane_pin);
      await aihub.claimed?.(id);
      return json({ claim: { repos: [] }, work_item: item() });
    }
    if (uri.endsWith('/session-verify')) return json({ matches: true, status: 'running' });
    return json(uri.endsWith('/session-end') ? {} : item());
  });
  const other = await recordingHub(t, async () => { await sleep(aihub.otherMs); return json({ items: [], machines: [] }); });
  const config = join(root, 'config.toml');
  writeFileSync(config, `[hub.default]\nserver = "${hub.url}"\napi_key = "fixture"\n[hub.other]\nserver = "${other.url}"\napi_key = "fixture"
[workspace."${join(root, 'ws')}"]\nname = "ws"\n${projects.map(project => `project.${project}.hub = "default"\n`).join('')}
[workspace."${join(root, 'ws2')}"]\nname = "ws2"\nproject.far.hub = "other"\n`, { mode: 0o600 });
  const logs: string[] = [];
  const settings = readConfig({ PF_STATION_STATE: join(root, 'state'), PF_STATION_PASSWORD: 'fixture',
    PF_STATION_ORIGIN: 'http://127.0.0.1', PF_STATION_WORKSPACE: join(root, 'ws') });
  const start = async () => {
    const launch = parseEngineArgs(['--config', config, '--workflows-dir', factory, '--data-dir', join(root, 'data'), '--socket', join(root, 'station.sock'),
      '--machine-id', 'fixture', '--git-remote-base', join(root, 'remote'), '--heartbeat-every', '0']);
    const station = production({ ...settings }, launch,
      { env: { HOME: root, PATH: process.env.PATH }, home: root, cwd: root, log: line => logs.push(line) });
    later(t, () => station.close());
    await station.start();
    assert.ok(station.engine(), logs.join('\n'));
    return station;
  };
  const all = () => {
    try { return readFileSync(join(control, 'inputs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string); }
    catch { return []; }
  };
  /** The host's pages, read as its signed-in user. */
  const pages = async (station: Awaited<ReturnType<typeof start>>) => {
    await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
    settings.origin.port = String((station.server.address() as { port: number }).port);
    const { origin } = settings.origin;
    const login = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ password: 'fixture' }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    return async (path: string) => {
      const answer = await fetch(origin + path, { headers: { cookie, origin } });
      return { status: answer.status, body: await answer.json() as Record<string, unknown> };
    };
  };
  return { start, pages, workspace: join(root, 'ws'), asked: () => hub.seen.map(row => row.uri), inputs: all, aihub, logs, hold };
}

/** Each ticket's butler was told PROJECT-V1; then the host stopped and the handbook changed. */
async function stopped(t: TestContext, letters: boolean) {
  const { start, inputs: all, aihub, logs, hold } = await rig(t);
  let seen = 0;
  const inputs = () => all().slice(seen);
  const first = await start();
  for (const wi of tickets) await first.services.hub('default').tools.call({ kind: 'user' }, '/run/start', { wi });
  await t.waitFor(() => assert.equal(inputs().length, 3), { timeout: 20_000 });
  for (const text of inputs()) assert.match(text, /^TICKET\n\nCOMMON\n\nPROJECT-V1\n\n/);
  if (letters) {
    writeFileSync(hold, '');
    for (const project of projects) {
      const send = (text: string) => first.services.mailbox.local({ kind: 'user' }).send({ to: `butler:default/${project}`, text,
        ref: { wi: `wi_${project}` }, scope: { hub: 'default', project } });
      // The butler may still be ending its first turn; whichever letter it takes, the last one waits.
      for (let n = 0; n < 2; n++) await send(`letter ${n}`);
      await eventually(async () => assert.equal((await send('waiting letter')).state, 'pending'));
    }
  }
  await first.close();
  rmSync(hold, { force: true });
  seen += inputs().length;
  aihub.book = 'PROJECT-V2';
  return { start, inputs, aihub, logs };
}

for (const [what, letters, otherMs] of [['letters waiting for its butlers', true, 0], ['another AIHub slow to start', false, 1_000]] as const) {
  test(`a restarted host with ${what} sends the changed project handbook with each first input`, { timeout: 60_000 }, async t => {
    const host = await stopped(t, letters);
    host.aihub.otherMs = otherMs;
    await host.start();
    const told = () => host.inputs().filter(text => text.includes('COMMON'));
    await t.waitFor(() => assert.equal(told().length, 3), { timeout: 20_000 });
    for (const text of told()) {
      assert.match(text, replaced);
      assert.match(text, /\n\nTICKET\n\nCOMMON\n\nPROJECT-V2\n\n/);
    }
    if (letters) await t.waitFor(() => assert.ok(host.inputs().length > 3), { timeout: 20_000 });
    assert.equal(told().length, 3, 'a later input carries no handbook again');
  });
}

test('an AIHub that never answers the handbook read holds up neither the start nor, for long, the letters', { timeout: 90_000 }, async t => {
  const host = await stopped(t, true);
  host.aihub.silent = true;
  const from = performance.now();
  await host.start();
  assert.ok(performance.now() - from < 5_000, `the start took ${Math.round(performance.now() - from)} ms`);
  await t.waitFor(() => {
    const first = host.inputs().filter(text => text.includes('COMMON'));
    assert.equal(first.length, 3);
    for (const text of first) assert.doesNotMatch(text, /PROJECT|手册已更新/);
  }, { timeout: 40_000 });
  assert.match(host.logs.join('\n'), /项目手册没读到/);
});

test("another host's letter to a ticket that is still being set up here waits for its butler, which reads it", { timeout: 60_000 }, async t => {
  const host = await rig(t);
  const station = await host.start();
  let during = false;
  host.aihub.claimed = async wi => {
    during = true;
    await station.services.office.receive('default', { queries: [], messages: [{ id: 'msg_early', seq: 1, conversation_id: 'conv_1', to_agent: `butler:${wi}`,
      from_agent: 'agent:0faf1898-ea66-41bb-8a09-6fa48381bdee', sender_id: 'usr_2', sender_name: '王五', text: '停着的时候写的', created_at: new Date().toISOString() }] });
  };
  await station.services.hub('default').tools.call({ kind: 'user' }, '/run/start', { wi: 'wi_one' });
  assert.ok(during);
  assert.deepEqual(await station.services.mailbox.local({ kind: 'user' }).inbox(), []);
  await t.waitFor(() => assert.ok(host.inputs().some(text => text.includes('id=msg_early') && text.includes('停着的时候写的')), host.inputs().join('\n---\n')), { timeout: 20_000 });
});

test("the page's search for other hosts' agents reaches this host's AIHub, page by page; one without the directory is too old", { timeout: 60_000 }, async t => {
  const host = await rig(t);
  const station = await host.start();
  const get = await host.pages(station);
  const session = station.services.sessions.store.create('pi', host.workspace).id;
  const far = { address: 'agent:0faf1898-ea66-41bb-8a09-6fa48381bdee', name: '部署', projects: ['one'], user_id: 'usr_2', user_name: '王五',
    machine_id: 'm-far', machine_name: 'far', last_active_at: '2026-12-25T01:00:00Z' };
  host.aihub.agents = { status: 200, body: JSON.stringify({ agents: [far], next_cursor: 'c2' }) };
  const search = (more = '') => get(`/api/aihub-agents?session=${session}${more}`);
  assert.deepEqual(await search(), { status: 200, body: { agents: [far], next_cursor: 'default:c2', me: 'usr_me', profile: 'default' } });
  await search(`&q=${encodeURIComponent('#640 部署')}&after=default:c2`);
  assert.deepEqual(host.asked().filter(uri => uri.startsWith('/api/v1/agents')).map(uri => Object.fromEntries(new URL(uri, 'http://hub').searchParams)), [
    { limit: '8', not_machine: 'fixture' }, { q: '#640 部署', after: 'c2', limit: '8', not_machine: 'fixture' },
  ]);
  host.aihub.agents = { status: 404, body: '404 page not found\n' };
  assert.deepEqual(await search().then(({ status, body }) => [status, body.error]), [409, 'AIHub 版本太旧，升级后才能选其他主机的会话。']);
});
