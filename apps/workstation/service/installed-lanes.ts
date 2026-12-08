import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { dataDir as defaultDataDir } from '@polyforge/pf-core/config';
import { isFactorySource, syncInstalled } from '@polyforge/pf-core/workflow';
import type { EngineLaunch } from '@polyforge/pf-station/engine';

/**
 * The launch the engine runs: a Bundle's workflows dir (a factory source) is brought into the host's installed lanes,
 * <data-dir>/workflows, and the engine runs those; any other dir (a development checkout) is run as it is. Runs before
 * every engine start, so no engine reads the tree while it changes; throws when the installed lanes cannot be written.
 */
export function installedLaunch(launch: EngineLaunch, env: NodeJS.ProcessEnv = process.env, home = homedir()): EngineLaunch {
  const factory = resolve(launch.workflowsDir !== '' ? launch.workflowsDir : 'workflows');
  if (!isFactorySource(factory)) return launch;
  const local = join(resolve(launch.dataDir !== '' ? launch.dataDir : defaultDataDir(home, env)), 'workflows');
  syncInstalled(factory, local);
  return { ...launch, workflowsDir: local };
}
