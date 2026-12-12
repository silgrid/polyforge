import { homedir } from 'node:os';
import { DefaultProfile } from '@polyforge/hub';
import { dataDir } from '../../../packages/settings/src/index.ts';
import { hubDir } from '../../../packages/workspace/src/index.ts';
import { EnvNodeCompileCache, nodeCompileCacheDir } from '../../../packages/session/src/runtime/spawn/index.ts';

// Node's compile cache for what a native session or a browser terminal starts (polyforge#286 G7, plan a): `pf` is a
// single-file script whose cold start the cache roughly halves. It is the directory the station's step and task
// agents get (pf-engine nodeCompileCacheDir under a Cell's data dir) — the default Cell's, under pf's data dir
// ($POLYFORGE_DATA_DIR, as the service's own pf calls name it, else ~/.local/share/polyforge). Not a secret; Node makes
// the directory on first use.

/** `NODE_COMPILE_CACHE` for a session's or terminal's environment. */
export function nodeCompileCacheEnv(): Record<typeof EnvNodeCompileCache, string> {
  return { [EnvNodeCompileCache]: nodeCompileCacheDir(hubDir(dataDir(homedir()), DefaultProfile)) };
}
