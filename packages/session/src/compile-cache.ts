import { homedir } from 'node:os';
import { DEFAULT_PROFILE } from '@polyforge/contract/host';
import { dataDir } from '@polyforge/settings';
import { hubDir } from '@polyforge/workspace';
import { EnvNodeCompileCache, nodeCompileCacheDir } from './runtime/spawn/stepagentdir.ts';

export function nodeCompileCacheEnv(): Record<typeof EnvNodeCompileCache, string> {
  return { [EnvNodeCompileCache]: nodeCompileCacheDir(hubDir(dataDir(homedir()), DEFAULT_PROFILE)) };
}
