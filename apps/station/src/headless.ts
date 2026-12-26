import { join, resolve } from 'node:path';
import { configFile, defaultConfigPath } from '@polyforge/settings';
import { createAntigravityAdapter, createClaudeAdapter, createPiAdapter, type Adapter, type Harness } from '@polyforge/session/service';
import type { EngineLaunch, EngineOptions } from './engine/index.ts';
import { stationServices } from './services.ts';
import { workspaceRootsOf } from './station.ts';

/** The socket-only entry has no pages, but drives the same sessions. */
export function headless(launch: EngineLaunch, opts: EngineOptions) {
  const root = resolve(opts.cwd, launch.dataDir || opts.env.POLYFORGE_DATA_DIR || join(opts.home, '.local/share/polyforge'));
  const state = join(root, 'station');
  const file = configFile(launch.config || defaultConfigPath({ ...opts.env, HOME: opts.home }));
  const roots = workspaceRootsOf(file);
  const adapters: Record<Harness, Adapter> = {
    pi: createPiAdapter(() => launch.piBin || 'pi', undefined, undefined, undefined, roots),
    claude: createClaudeAdapter(() => launch.claudeBin || 'claude', state),
    antigravity: createAntigravityAdapter(() => opts.env?.PF_STATION_AGY || 'agy', state),
  };
  return stationServices({ workspace: opts.cwd, state, adapters }, undefined, opts.log);
}
