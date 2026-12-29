import { join, resolve } from 'node:path';
import { configFile, defaultConfigPath } from '@polyforge/settings';
import { createAntigravityAdapter, createClaudeAdapter, createCodexAdapter, createPiAdapter, type Adapter, type Harness } from '@polyforge/session/host';
import type { EngineLaunch, EngineOptions } from '../../src/engine/index.ts';
import { stationServices } from '../../src/services.ts';
import { workspaceRootsOf } from '../../src/station.ts';

export function headless(launch: EngineLaunch, opts: EngineOptions) {
  const root = resolve(opts.cwd, launch.dataDir || opts.env.POLYFORGE_DATA_DIR || join(opts.home, '.local/share/polyforge'));
  const state = join(root, 'station');
  const file = configFile(launch.config || defaultConfigPath({ ...opts.env, HOME: opts.home }));
  const roots = workspaceRootsOf(file);
  const adapters: Record<Harness, Adapter> = {
    pi: createPiAdapter(() => launch.piBin || 'pi', undefined, undefined, undefined, roots),
    claude: createClaudeAdapter(() => launch.claudeBin || 'claude', state),
    antigravity: createAntigravityAdapter(() => opts.env?.PF_STATION_AGY || 'agy', state),
    codex: createCodexAdapter(() => opts.env?.PF_STATION_CODEX || 'codex', state, () => true),
  };
  return stationServices({ workspace: opts.cwd, state, adapters }, undefined, opts.log);
}
