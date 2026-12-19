import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { socketOperation } from '@polyforge/contract';
import { contentHash, formatLane, initializeWorkspace } from '@polyforge/workflow';
import { reachTools } from './reach-tools.mts';
import { authorize, identify } from '@polyforge/identity';
import { createBus } from '@polyforge/events';
import { butlerAddress, createMailbox } from '@polyforge/messaging';
import { readConfig } from '../../packages/settings/index.ts';
import { createStation } from '../../apps/station/src/station.ts';
import { createEngine, parseEngineArgs } from '../../apps/station/src/engine/index.ts';
import { selectPage } from '../../apps/station/src/faces/http.ts';

const root = await mkdtemp(join(tmpdir(), 'station-reach-'));
const workspace = join(root, 'workspace');
const scenarioWorkspace = join(root, 'scenario-workspace');
const config = join(root, 'config.toml');
const workflows = fileURLToPath(new URL('../../workflows', import.meta.url));
const adapter = { available: async () => false, start: async () => { throw new Error('unexpected start'); } };
const principals = ['none', 'host', 'device', 'step', 'task', 'butler'] as const;

async function inventory() {
  await mkdir(workspace);
  await mkdir(scenarioWorkspace);
  await writeFile(config, `[hub.default]
server = "http://127.0.0.1:9"
api_key = "fixture"
machine_id = "fixture"
[workspace."${workspace}"]
name = "workspace"
[workspace."${workspace}".project.fixture]
hub = "default"
`, { mode: 0o600 });
  const env = { HOME: root, XDG_CONFIG_HOME: root, PATH: process.env.PATH ?? '' };
  const engine = await createEngine(parseEngineArgs(['--config', config, '--data-dir', join(root, 'data'),
    '--workflows-dir', workflows,
    '--pi-bin', join(root, 'pi'), '--claude-bin', join(root, 'claude')]), { home: root, cwd: root, env, log: () => {} });
  const bus = createBus();
  const stationConfig = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'https://fixture.test',
    PF_STATION_WORKSPACE: workspace, PF_STATION_STATE: join(root, 'state'), PF_STATION_PF: join(root, 'pf') });
  stationConfig.factoryWorkflows = workflows;
  const station = createStation(stationConfig,
    { pi: adapter, claude: adapter }, undefined, bus, { cgroup: root, proc: root });
  try {
    const socket = engine.router.routes().map(row => socketOperation(row.method, row.path));
    const production = [...socket, ...station.operations].map(row => {
      const path = row.path.replaceAll(/\{[^}]+\}/g, 'sample');
      const entry = row.face === 'socket' ? row : selectPage(row.face, row.method, path, row.variant === 'native', row.variant === 'reveal')?.operation;
      if (entry !== row) throw new Error(`unreachable: ${row.method} ${path}`);
      const allow = principals.filter(kind => {
        if (row.face !== 'socket') return authorize({ kind: kind === 'host' ? 'user' : kind }, row);
        try {
          const caller = identify(row.method, path, kind === 'host' ? undefined : kind, '', {
            resolve: value => value === 'step' || value === 'task' || value === 'butler' ? { kind: value, cell: 'default', wi: 'w', step: 's', round: 1, spawnN: 1 } : null,
          });
          return authorize(caller, row);
        } catch { return false; }
      });
      return { ...row, allow };
    });
    const scope = { hub: 'default', project: 'fixture' };
    const service = createMailbox({ state: root, bus, projectOf: () => scope, deliver: async () => { throw new Error('unexpected delivery'); } });
    const to = butlerAddress(scope);
    const files = { 'LANE.md': formatLane({ lane: 'sample', summary: 'fixture', format: 1,
      steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'fixture'), 'work.md': 'example' };
    const factory = join(root, 'factory');
    await mkdir(join(factory, 'sample'), { recursive: true });
    for (const [file, data] of Object.entries(files)) await writeFile(join(factory, 'sample', file), data);
    await initializeWorkspace(factory, scenarioWorkspace);
    const fakeChat = {
      async modelChain() { return ['pi:fixture/model:off']; },
      async ask() { return { text: JSON.stringify({ reply: 'ok', draft: null }), candidate: 'pi:fixture/model:off' }; },
    };
    const hub = { async doRaw(method: string, path: string) {
      if (method === 'GET') return Buffer.from(JSON.stringify(path.endsWith('/workflows') ? [] : files));
      return Buffer.from(JSON.stringify({ name: 'sample', version: 1 }));
    } };
    const scenarioPorts = { bus, mailbox: { service, scope }, state: join(root, 'scenario-state'), chat: fakeChat,
      workflow: { workspace: scenarioWorkspace, factory, project: scope.project, version: 1, hub, profile: 'default' } };
    const { fixture, measured } = await reachTools(scenarioPorts);
    const draftQuery = new URLSearchParams({ workspace: scenarioWorkspace, project: scope.project, profile: 'default' });
    const makeDraft = async (name: string) => (await fixture.call({ kind: 'user' }, 'http POST /api/lanes/drafts',
      { query: draftQuery, body: { kind: 'new', name } })) as { id: string };
    const draftIds = {
      read: (await makeDraft('reach-read')).id, write: (await makeDraft('reach-write-draft')).id,
      delete: (await makeDraft('reach-delete')).id, save: (await makeDraft('reach-save')).id,
      apply: (await makeDraft('reach-apply')).id, chat: (await makeDraft('reach-chat')).id,
    };
    const laneBody = (method: string, path: string): Record<string, unknown> => {
      if (method === 'GET') return {};
      if (path === '/api/lanes/write') return { name: 'reach-write', files };
      if (path === '/api/lanes/remove') return { name: 'reach-write', ifHash: 'sha256:' + '0'.repeat(64) };
      if (path === '/api/lanes/publish') return { name: 'sample' };
      if (path === '/api/lanes/install') return { name: 'sample', version: 1 };
      if (path === '/api/lanes/builtin') return { name: 'sample', seedHash: contentHash(files), expect: 'installed', ifHash: contentHash(files) };
      if (path === '/api/lanes/drafts') return { kind: 'new', name: 'reach-open' };
      if (path === '/api/lanes/drafts/{id}') return method === 'DELETE' ? { ifRevision: 1 }
        : method === 'PUT' ? { ifRevision: 1, summary: 'reach update' } : {};
      if (path.endsWith('/save')) return { ifRevision: 1 };
      if (path.endsWith('/apply')) return { ifRevision: 1, proposalId: 'pr_0000000000000000' };
      if (path.endsWith('/chat')) return { ifRevision: 1, message: 'hi' };
      return {};
    };
    const scenarios = [];
    for (const row of fixture.operations) {
      const toolReach = measured.get(row);
      if (toolReach) {
        scenarios.push({ ...row, allow: toolReach });
        continue;
      }
      const allow = [];
      for (const kind of principals) {
        try {
          const address = kind === 'butler' ? to : 'owner';
          const query = new URLSearchParams({ for: address, topics: 'mailbox/owner', wait: '0s',
            workspace: scenarioWorkspace, project: scope.project, profile: 'default', name: 'sample' });
          let body: Record<string, unknown>;
          let params: Record<string, string> | undefined;
          if (row.path.startsWith('/api/lanes')) {
            body = laneBody(row.method, row.path);
            if (row.path.includes('{id}')) {
              const id = row.path === '/api/lanes/drafts/{id}'
                ? (row.method === 'GET' ? draftIds.read : row.method === 'PUT' ? draftIds.write : draftIds.delete)
                : row.path.endsWith('/save') ? draftIds.save : row.path.endsWith('/apply') ? draftIds.apply : draftIds.chat;
              params = { id };
            }
          } else {
            body = { to, text: 'fixture', name: 'sample', target: 'copy', files, version: 1 };
          }
          if ((row.path === '/msg/ack' && (kind === 'host' || kind === 'butler')) ||
              (row.path === '/api/inbox/ack' && (kind === 'host' || kind === 'device'))) {
            const box = service.for({ kind: 'user' }, scope);
            body.id = (await box.send('owner', address, { text: 'ack fixture' })).id;
          }
          if (row.path.includes('/msg/local/reply') || row.path.includes('/local-messages/reply') ||
              row.path.includes('/msg/local/status') || row.path.includes('/local-messages/status')) {
            const actor = kind === 'host' ? { kind: 'user' as const }
              : { kind: kind === 'step' ? 'step' as const : 'butler' as const, address: 'session:fixture' as const };
            const sent = await service.local(actor).send({ to: 'user:owner@localhost', text: 'local fixture' });
            if (row.path.includes('/reply')) body.id = sent.id;
            else query.set('id', sent.id);
          }
          await fixture.call({ kind: kind === 'host' ? 'user' : kind, session: 'fixture' },
            `${row.face} ${row.method} ${row.path}`, { query, body, ...(params ? { params } : {}) });
          allow.push(kind);
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === 'DAEMON-403') continue;
          if (!code?.startsWith('HTTP-')) throw error;
          allow.push(kind);
        }
      }
      scenarios.push({ ...row, allow });
    }
    return { production, scenario: scenarios };
  } finally {
    await station.close();
    await engine.shutdown('test');
  }
}
try { console.log(JSON.stringify(await inventory())); }
finally { await rm(root, { recursive: true, force: true }); }
