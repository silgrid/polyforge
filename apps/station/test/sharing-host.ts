import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { api } from '@polyforge/contract/host';
import { readConfig } from '@polyforge/settings/host';
import { formatLane } from '@polyforge/workflow/host';
import { later } from '../../../test/fixtures/teardown.ts';
import { recordingHub, type HubReply, type HubSeen } from '../../../test/ts/hub.mts';
import { parseEngineArgs } from '../src/engine/index.ts';
import { production } from '../src/production.ts';

const fakePi = new URL('../../../test/fixtures/butler/fake-pi.mjs', import.meta.url);

export async function sharingHost(t: TestContext, tickets: readonly string[] = [],
  { prompt = "() => 'ok'", answer = () => undefined }: { prompt?: string; answer?(request: HubSeen): HubReply | undefined | Promise<HubReply> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sharing-'));
  later(t, () => rmSync(root, { recursive: true, force: true }));
  const factory = join(root, 'lanes'), workspace = join(root, 'ws'), state = join(root, 'state'), pi = join(root, 'fake-pi.mjs');
  for (const dir of [join(factory, 'sample'), join(factory, '_butler'), workspace]) mkdirSync(dir, { recursive: true });
  copyFileSync(fakePi, pi);
  chmodSync(pi, 0o755);
  writeFileSync(join(root, 'brain.mjs'),
    `export const guard = () => {};\nexport const createBrain = () => ({ stop() {}, tokens: () => 0, prompt: ${prompt} });\n`);
  const old = process.env.PF_STATION_PI;
  process.env.PF_STATION_PI = pi;
  later(t, () => { if (old === undefined) delete process.env.PF_STATION_PI; else process.env.PF_STATION_PI = old; });
  for (const part of ['ticket', 'common']) writeFileSync(join(factory, '_butler', `${part}.md`), part);
  writeFileSync(join(factory, 'sample', 'LANE.md'), formatLane({ format: 1, lane: 'sample', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'body'));
  writeFileSync(join(factory, 'sample', 'work.md'), 'step');
  for (const wi of tickets) execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', join(root, 'remote', `${wi}.git`)]);

  const pins = new Map<string, unknown>();
  const json = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
  const hub = await recordingHub(t, async seen => {
    const { uri, body } = seen, answered = await answer(seen);
    if (answered) return answered;
    if (uri.endsWith('/machines/heartbeat')) {
      return json({ registered: false, machine_id: 'fixture', operator_id: 'usr_me', machine_face_version: 2, telemetry_version: 1 });
    }
    if (uri.includes('/machines/inbox')) return undefined;
    if (uri.endsWith('/machines/agents')) return json({ refused: [] });
    const id = tickets.find(wi => uri.includes(wi));
    if (!id) return json({ items: [], machines: [] });
    const item = () => ({ id, status: 'ready', project: 'demo', bundle_name: 'sample', goal: 'test', lane_pin: pins.get(id) });
    if (uri.endsWith('/claim')) {
      pins.set(id, JSON.parse(body.toString()).lane_pin);
      return json({ claim: { repos: [] }, work_item: item() });
    }
    if (uri.endsWith('/session-verify')) return json({ matches: true, status: 'running' });
    return json(uri.endsWith('/session-end') ? {} : item());
  });
  const config = join(root, 'config.toml');
  writeFileSync(config, `[host]\nmax_jobs = 8\n[hub.default]\nserver = "${hub.url}"\napi_key = "fixture"
[workspace."${workspace}"]\nname = "ws"\nproject.demo.hub = "default"\n`, { mode: 0o600 });

  async function start() {
    const settings = readConfig({ PF_STATION_STATE: state, PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
      PF_STATION_WORKSPACE: workspace });
    const launch = parseEngineArgs(['--config', config, '--workflows-dir', factory, '--data-dir', join(root, 'data'),
      '--socket', join(root, 'station.sock'), '--machine-id', 'fixture', '--git-remote-base', join(root, 'remote'), '--heartbeat-every', '10m']);
    const station = production(settings, launch, { env: { HOME: root, PATH: process.env.PATH }, home: root, cwd: root, log() {} });
    later(t, () => station.close());
    await station.start();
    await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
    settings.origin.port = String((station.server.address() as { port: number }).port);
    const { origin } = settings.origin;
    const login = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ password: 'fixture' }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    async function page<T = Record<string, unknown>>(method: string, path: string, body?: unknown) {
      const answer = await fetch(origin + path, { method, headers: { cookie, origin, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: answer.status, body: await answer.json() as T };
    }
    return { station, services: station.services, page };
  }
  const sent = <T>(path: string) => hub.seen.filter(({ uri }) => uri.endsWith(path)).map(({ body }) => JSON.parse(body.toString()) as T);
  return { start, root, state, workspace, config, sent,
    beats: () => sent<api.MachineHeartbeat>('/machines/heartbeat'), reports: () => sent<api.AgentsReport>('/machines/agents') };
}
