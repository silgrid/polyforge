import { join, resolve } from 'node:path';
import { createClaudeAdapter, createPiAdapter } from '@polyforge/session/service';
import type { EngineLaunch, EngineOptions } from './engine/index.ts';
import { stationServices } from './services.ts';

/** The socket-only entry has no pages, but drives the same sessions. */
export function headless(launch: EngineLaunch, opts: EngineOptions) {
  const root = resolve(opts.cwd, launch.dataDir || opts.env.POLYFORGE_DATA_DIR || join(opts.home, '.local/share/polyforge'));
  return stationServices({ workspace: opts.cwd, state: join(root, 'station'), adapters: {
    pi: createPiAdapter(() => launch.piBin || 'pi'), claude: createClaudeAdapter(() => launch.claudeBin || 'claude'),
  } }, undefined, opts.log);
}
