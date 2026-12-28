// carries: apps/station/src/services.ts packages/execution/src/station/ticket-mail.ts apps/station/src/station.ts apps/station/src/faces/execution.ts packages/execution/src/station/connect.ts packages/execution/src/station/answers.ts packages/execution/src/station/members.ts packages/execution/src/station/projects.ts packages/execution/src/station/ticket-butler-session.ts packages/session/src/service/turns.ts
// A ticket on the production host, its steps and its butler on a Claude Code account whose allowance runs out: only the
// command, the AIHub and the clock are the test's.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { topics } from '@polyforge/events';
import type { Connection } from '@polyforge/execution';
import { readConfig } from '@polyforge/settings/host';
import { claudeAccounts, handClock } from '../../../../test/fixtures/claude-accounts.mts';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';
import { owner } from '../../src/services.ts';
import { setEnv } from '../session/claude-station.ts';

const T = { timeout: 90_000 };
const wi = 'wi_t', hub = 'default', project = 'p', signIn = 'login of default';
const asked = (text: string | undefined) => /^订阅额度恢复了/.test(text ?? '');

async function host(t: TestContext) {
  const h = claudeAccounts(t);
  const b = await h.add('B');
  await h.use('default');
  const lanes = join(h.root, 'lanes'), config = join(h.root, 'config.toml');
  mkdirSync(join(lanes, '_butler'), { recursive: true });
  for (const name of ['common', 'ticket']) writeFileSync(join(lanes, '_butler', `${name}.md`), '手册');
  const aihub = await recordingHub(t, ({ uri }) => ({ status: 200, body: JSON.stringify(uri.includes('/work-items/wi_') ? { id: wi, project, status: 'running' }
    : uri.includes('/work-items') || uri.includes('/ready-queue') ? { view: 'items', items: [], total: 0, next_cursor: '' }
      : uri.endsWith('/projects/p') ? { id: project, name: project, status: 'active', settings: {}, settings_rev: 1 } : {}) }));
  writeFileSync(config, `[hub.${hub}]\nserver = "${aihub.url}"\napi_key = "fixture"\n[workspace."${h.workspace}"]\nname = "ws"\nproject.${project}.hub = "${hub}"\n`, { mode: 0o600 });
  writeProjectSettings(config, hub, project, { butler: { ticket: { models: ['claude:fixture'] } } });
  setEnv(t, { PF_STATION_CLAUDE: h.binary });
  const launch = parseEngineArgs(['--config', config, '--server', aihub.url, '--api-key', 'fixture', '--socket', join(h.root, 's.sock'), '--machine-id', 'm',
    '--data-dir', join(h.root, 'data'), '--workflows-dir', lanes, '--claude-bin', h.binary, '--heartbeat-every', '0', '--git-remote-base', join(h.root, 'remote')]);
  const settings = readConfig({ PF_STATION_PASSWORD: 'fixture password', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: h.state, PF_STATION_WORKSPACE: h.workspace });
  const station = production(settings, launch, { home: h.home, cwd: h.workspace, env: { HOME: h.home, PATH: process.env.PATH ?? '/usr/bin:/bin' }, log() {} });
  later(t, () => station.close());
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  settings.origin.port = String(address.port);
  const { origin } = settings.origin;
  let cookie = '';
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(origin + path, { method: body ? 'POST' : 'GET', ...(body !== undefined && { body: JSON.stringify(body) }),
      headers: { origin, cookie, ...(body !== undefined && { 'content-type': 'application/json' }) } });
    assert.equal(response.status, 200, `${path}: ${response.status}`);
    cookie ||= response.headers.get('set-cookie')?.split(';')[0] ?? '';
    return await response.json() as any;
  };
  await api('/api/web-auth', { password: 'fixture password' });
  await station.start();
  const { services } = station, { sessions } = services;
  const c = services.hub(hub) as Connection;
  const clock = handClock(t);
  const lane = join(c.root, wi, 'lane');
  mkdirSync(lane, { recursive: true });
  for (const name of ['LANE', 'build', 'review']) writeFileSync(join(lane, `${name}.md`), name);
  mkdirSync(join(c.root, '.claims'), { recursive: true });
  writeFileSync(join(c.root, '.claims', wi), JSON.stringify({ session: 'claim', project }));
  const steps = ['build', 'review'].map(id => ({ id, run: 'session', brief: `${id}.md` }));
  await c.guard.open(wi, { project, slug: 'p#1', repos: [], header: { lane: 'lane', steps } } as never,
    { step: Object.fromEntries(steps.map(({ id }) => [id, { models: ['claude:fixture'] }])) } as never);
  const waits: { step?: string; until?: string }[] = [];
  services.bus.subscribe([topics.run(hub, wi)], null, event => {
    if ('reset' in event || event.kind !== 'step.quota_wait') return;
    const { step, until, wi: of } = event.data as { step?: string; until?: string; wi: string };
    assert.equal(of, wi);
    waits.push({ ...(step && { step }), ...(until && { until }) });
  });
  const butler = () => c.projects.rowFor(project, wi)?.view().sessionId ?? '';
  const prompts = (id: string) => h.rows().filter(row => row.event === 'prompt' && row.session === id).map(row => row.text);
  const idle = (id: string) => Boolean(id) && !sessions.busy(id);
  await h.until('the butler’s first turn', () => prompts(butler()).length === 1 && idle(butler()));
  const reset = Math.ceil(Date.now() / 1000) * 1000 + 3_600_000;
  return {
    ...h, ...clock, b, c, api, services, sessions, butler, prompts, idle, waits, reset, due: reset + 60_000,
    iso: new Date(reset + 60_000).toISOString(),
    run: () => c.guard.get(wi),
    use: (account: string) => api('/api/settings/accounts/claude/sign-in', { action: 'enable', account }),
    say: (id: string, text: string) => sessions.deliver(owner, { id, text }),
    step: async (step: string) => {
      await c.tools.call({ kind: 'user' }, '/agent/start', { wi, role: 'step', step });
      return c.guard.get(wi).session!;
    },
    held: (id: string) => h.until('the wait', () => sessions.quotaUntil(id) === reset + 60_000),
    async said() {
      const { cards } = await api('/api/polyforge/cards');
      const card = cards.find((row: { wi?: string }) => row.wi === wi);
      const { members } = await api(`/api/polyforge/runs/${wi}?hub=${hub}&project=${project}`);
      const show = await c.tools.call({ kind: 'user' }, '/run/show', { wi }) as { quota?: unknown };
      return { status: card?.status, card: card?.quota, show: show.quota,
        page: Object.fromEntries(Object.entries(members.quota as Record<string, { until?: string }>).flatMap(([step, { until }]) => until ? [[step, until]] : [])) };
    },
  };
}

test('a held step and a held butler show when they go on', T, async t => {
  const h = await host(t);
  h.limit(signIn, h.reset);
  const build = await h.step('build');
  await h.held(build);
  await h.until('the news', () => h.waits.length === 1);
  assert.deepEqual(h.waits, [{ step: 'build', until: h.iso }]);
  const waiting = { step: 'build', until: h.iso };
  assert.deepEqual(await h.said(), { status: 'running', card: waiting, show: waiting, page: { build: h.iso } });
  // Longer than the butler gathers its events.
  await delay(1500);
  assert.equal(h.prompts(h.butler()).length, 1, 'the wait does not wake the butler');
  await h.say(h.butler(), 'how is it going');
  await h.held(h.butler());
  assert.deepEqual(h.waits[1], { until: h.iso });
  assert.deepEqual(await h.said(), { status: 'running', card: waiting, show: waiting, page: { build: h.iso, butler: h.iso } });
  h.lift();
  await h.say(build, 'go on');
  await h.until('the step to go on', () => h.waits.length === 3);
  assert.deepEqual(h.waits[2], { step: 'build' });
  const butler = { step: 'butler', until: h.iso };
  assert.deepEqual(await h.said(), { status: 'running', card: butler, show: butler, page: { butler: h.iso } });
  await h.say(h.butler(), 'go on');
  await h.until('the butler to go on', () => h.waits.length === 4);
  assert.deepEqual(h.waits[3], {});
  assert.deepEqual(await h.said(), { status: 'running', card: undefined, show: undefined, page: {} });
});

test("a step woken before its round counts from there what it waits, not what it had waited", T, async t => {
  const h = await host(t);
  h.limit(signIn, h.reset);
  const { session } = await h.c.tools.wake({ wi, step: 'build', from: 'review' }) as { session: string };
  await h.held(session);
  const waited = async () => (await h.api(`/api/polyforge/runs/${wi}?hub=${hub}&project=${project}`)).members.quota.build.heldMs / 60_000;
  h.pass(40 * 60_000);
  assert.ok(await waited() >= 40);
  assert.equal(await h.step('build'), session);
  await h.until('the refusal of its round', () => h.prompts(session).length === 2 && h.idle(session));
  await h.held(session);
  const start = await waited();
  assert.ok(start >= 0 && start < 1, String(start));
  h.pass(10 * 60_000);
  const later = await waited();
  assert.ok(later >= 10 && later < 11, String(later));
});

test('a step that is done stays while the butler or another step it may hear from waits for its allowance', T, async t => {
  const h = await host(t);
  await h.say(h.butler(), 'hold');
  await h.until('the butler’s turn', () => h.prompts(h.butler()).length === 2);
  const build = await h.step('build');
  await h.until('its reply', () => h.prompts(build).length === 1 && h.idle(build));
  h.limit(signIn, h.reset);
  h.tell('go');
  await h.held(h.butler());
  await delay(200);
  assert.equal(h.run().session, build);
  assert.ok(h.sessions.hosts.has(build));
  const { session: review } = await h.c.tools.wake({ wi, step: 'review', from: 'build' }) as { session: string };
  await h.held(review);
  h.lift();
  await h.say(h.butler(), 'go on');
  await h.until('the butler’s end', () => h.idle(h.butler()));
  await delay(200);
  assert.equal(h.run().session, build);
  assert.ok(h.sessions.hosts.has(build));
  h.fire(h.due);
  await h.until('the step’s end', () => h.run().session === undefined);
  assert.deepEqual(h.c.guard.ledger(wi).at(-1)!.change, { kind: 'step.ended', session: build, cause: 'ended_without_result' });
  assert.ok(asked(h.prompts(review).at(-1)));
});

test('a letter to a step that waits for its allowance arrives once it goes on, and once only', T, async t => {
  const h = await host(t);
  h.limit(signIn, h.reset);
  const build = await h.step('build');
  await h.held(build);
  await h.services.mailbox.local({ kind: 'butler', address: `session:${h.butler()}` }).send({
    to: `agent:${h.c.guard.members(wi).agents.build}@localhost`, text: 'THE LETTER', workItem: wi, scope: { hub, project } });
  await delay(200);
  assert.equal(h.prompts(build).length, 1);
  h.lift();
  h.fire(h.due);
  await h.until('the letter', () => h.prompts(build).length === 3 && h.idle(build));
  await delay(200);
  assert.deepEqual(h.prompts(build).slice(1).map(text => [asked(text), text!.includes('THE LETTER')]), [[true, false], [false, true]]);
});

test('enabling another account tries it at once; adding or renaming one does not', T, async t => {
  const h = await host(t);
  h.limit(signIn, h.reset);
  const build = await h.step('build');
  await h.held(build);
  const account = '/api/settings/accounts/claude/sign-in';
  await h.api(account, { action: 'rename', account: h.b, name: 'BB' });
  await h.api(account, { action: 'add', name: 'C' });
  await delay(200);
  assert.equal(h.prompts(build).length, 1);
  assert.equal(h.sessions.quotaUntil(build), h.due);
  await h.use(h.b);
  await h.until('the other account', () => h.prompts(build).length === 2);
  assert.ok(asked(h.prompts(build)[1]));
  assert.deepEqual(h.rows().filter(row => row.event === 'prompt' && row.session === build).map(row => row.signIn), [signIn, 'login of B']);
});

test("a parked ticket's butler does not go on at the reset", T, async t => {
  const h = await host(t);
  h.limit(signIn, h.reset);
  const id = h.butler();
  h.c.projects.rowFor(project, wi)!.driver.ownerReady();
  await h.held(id);
  await h.c.tools.pause(wi);
  await h.until('its session to go', () => !h.sessions.hosts.has(id));
  assert.equal(h.sessions.quotaUntil(id), undefined);
  assert.equal((await h.said()).status, 'paused');
  h.lift();
  h.fire(h.due);
  // A turn that failed would be sent again after 10 seconds.
  await delay(11_000);
  assert.equal(h.prompts(id).length, 2);
  assert.equal(h.sessions.hosts.has(id), false);
});
