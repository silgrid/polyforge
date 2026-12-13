import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { socketOperation, op } from '@polyforge/contract';
import { authorize, identify } from '@polyforge/identity';
import { readConfig } from '../../packages/settings/index.ts';
import { createStation } from '../../apps/station/src/station.ts';
import { createEngine, parseEngineArgs } from '../../apps/station/src/engine/index.ts';
import { scenario } from '../../apps/station/src/faces/scenario.ts';
import { selectPage } from '../../apps/station/src/faces/http.ts';

const root = await mkdtemp(join(tmpdir(), 'station-reach-'));
const workspace = join(root, 'workspace');
const config = join(root, 'cli.toml');
const workflows = fileURLToPath(new URL('../../workflows', import.meta.url));
const adapter = { available: async () => false, start: async () => { throw new Error('unexpected start'); } };
const principals = ['none', 'host', 'device', 'step', 'task', 'butler'] as const;

async function inventory() {
  await mkdir(workspace);
  await writeFile(config, `[workspace."${workspace}"]\nprojects = ["fixture"]\n`, { mode: 0o600 });
  const env = { HOME: root, XDG_CONFIG_HOME: root, PATH: process.env.PATH ?? '' };
  const engine = await createEngine(parseEngineArgs(['--config', config, '--data-dir', join(root, 'data'),
    '--server', 'http://127.0.0.1:9', '--api-key', 'fixture', '--machine-id', 'fixture', '--workflows-dir', workflows,
    '--pi-bin', join(root, 'pi'), '--claude-bin', join(root, 'claude')]), { home: root, cwd: root, env, log: () => {} });
  const station = createStation(readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'https://fixture.test',
    PF_STATION_WORKSPACE: workspace, PF_STATION_STATE: join(root, 'state'), PF_STATION_PF: join(root, 'pf') }),
    { pi: adapter, claude: adapter }, undefined, undefined, { cgroup: root, proc: root });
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
            resolve: value => value === 'step' || value === 'task' ? { kind: value, cell: 'default', wi: 'w', step: 's', round: 1, spawnN: 1 } : null,
          });
          return authorize(caller, row);
        } catch { return false; }
      });
      return { ...row, allow };
    });
    const echo = async () => true;
    const fixture = scenario({ events: echo, mailbox: { send: echo, inbox: echo, ack: echo },
      tools: { paths: ['/run/show', '/step/handoff'], call: echo },
      toolOps: [op('socket', 'POST /run/show', ['user', 'butler']), op('socket', 'POST /step/handoff', ['step'])] });
    const scenarios = [];
    for (const row of fixture.operations) {
      const allow = [];
      for (const kind of principals) {
        try {
          await fixture.call({ kind: kind === 'host' ? 'user' : kind }, `${row.face} ${row.method} ${row.path}`, { query: new URLSearchParams('for=owner') });
          allow.push(kind);
        } catch (error) { if ((error as { code?: string }).code !== 'DAEMON-403') throw error; }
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
