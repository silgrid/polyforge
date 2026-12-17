import { join, resolve } from 'node:path';
import { configFile, defaultConfigPath } from '@polyforge/settings';
import { createClaudeAdapter, createPiAdapter } from '@polyforge/session/service';
import type { EngineLaunch, EngineOptions } from './engine/index.ts';
import { stationServices } from './services.ts';
import { workspaceRootsOf } from './station.ts';

/** The socket-only entry has no pages, but drives the same sessions. */
export function headless(launch: EngineLaunch, opts: EngineOptions) {
  const root = resolve(opts.cwd, launch.dataDir || opts.env.POLYFORGE_DATA_DIR || join(opts.home, '.local/share/polyforge'));
  const file = configFile(launch.config || defaultConfigPath({ ...opts.env, HOME: opts.home }));
  const roots = workspaceRootsOf(file);
  return stationServices({ workspace: opts.cwd, state: join(root, 'station'), adapters: {
    pi: createPiAdapter(() => launch.piBin || 'pi', undefined, undefined, undefined, roots),
    claude: createClaudeAdapter(() => launch.claudeBin || 'claude'),
  } }, undefined, opts.log);
}
