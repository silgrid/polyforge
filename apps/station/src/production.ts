import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createBus } from '@polyforge/events';
import { engineDownText, engineRetryMs, engineRetrySoonMs } from '@polyforge/execution';
import { parseHostOpState } from '@polyforge/host';
import { errorText } from '@polyforge/kernel';
import { pfEnv } from './assemble.ts';
import { configFile, defaultConfigPath } from '@polyforge/settings';
import { createAntigravityAdapter, createClaudeAdapter, createHarnesses, createPiAdapter, type Adapter, type Harness } from '@polyforge/session/service';
import { agyManifestUrl, createAgyInstaller } from '@polyforge/host/station';
import { piVariables, type Config } from '@polyforge/settings/service';
import { assembleCalls } from './assemble.ts';
import { createEngine, EngineRefusal, type EngineHost, type EngineLaunch, type EngineOptions } from './engine/index.ts';
import { hostDataDir } from './engine/station.ts';
import { customWorkflowsDir } from '@polyforge/workflow';
import { createStation, workspaceRootsOf } from './station.ts';

/** A readdress only restarts the station: it neither waits for idle nor resumes, so its record holds back no work. */
function maintenance(state: string) {
  try { return parseHostOpState(readFileSync(join(state, 'host', 'host-op.json'), 'utf8')).kind !== 'readdress'; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

/** Pages stay available for repairs even when a connection refuses startup. */
export function production(config: Config, launch: EngineLaunch | undefined, opts: EngineOptions, issue?: string) {
  const configPath = launch?.config || defaultConfigPath({ ...opts.env, HOME: opts.home });
  const file = configFile(configPath);
  let current: EngineHost | undefined;
  let down = issue ?? 'starting';
  let failures = 0;
  let retry: NodeJS.Timeout | undefined;
  let starting: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  config.pfCalls = assembleCalls({ engine: () => current?.router ?? null, down: () => down, env: pfEnv(), configPath,
    retry: () => schedule(engineRetrySoonMs) });
  config.engineDown = () => current ? undefined : engineDownText(down);
  const roots = workspaceRootsOf(file);
  const harnesses = createHarnesses(config, undefined, undefined, undefined, { registeredWorkspaces: roots,
    agyInstaller: createAgyInstaller({ workspace: config.workspace, registeredWorkspaces: roots,
      manifestUrl: agyManifestUrl(process.platform, process.arch) }) });
  const piEnv = () => piVariables(config.state);
  const adapters: Record<Harness, Adapter> = {
    pi: createPiAdapter(() => harnesses.executable('pi'), undefined, undefined, piEnv, roots),
    claude: createClaudeAdapter(() => harnesses.executable('claude'), config.state),
    antigravity: createAntigravityAdapter(() => harnesses.executable('antigravity'), config.state, () => harnesses.ready('antigravity')),
  };
  if (launch) {
    config.factoryWorkflows = resolve(opts.cwd, launch.workflowsDir || 'workflows');
    config.customWorkflows = customWorkflowsDir(hostDataDir(launch, opts));
  }
  const pages = createStation(config, adapters, harnesses, createBus(), undefined, undefined, { launch, log: opts.log, env: opts.env });
  function schedule(delay: number) {
    if (!launch || current || closing) return;
    clearTimeout(retry);
    retry = setTimeout(() => void start(), delay);
  }
  async function attempt(input: EngineLaunch) {
    try {
      const engine = await createEngine(input, { ...opts, harnesses: cell => harnesses.statuses(cell), piEnv,
        hostPausedOnStart: () => !!config.native && maintenance(config.state) }, pages.services);
      await engine.start();
      current = engine;
      failures = 0;
      void engine.done.then(code => {
        current = undefined;
        down = `stopped with exit code ${code}`;
        if (code !== 0) process.exitCode = code;
        void close();
      });
    } catch (error) {
      down = errorText(error);
      opts.log(`pf daemon: ${error instanceof EngineRefusal ? 'refusing to start: ' : ''}${down}`);
      schedule(engineRetryMs(++failures));
    }
  }
  function start(): Promise<void> {
    if (!launch || current || closing) return Promise.resolve();
    clearTimeout(retry);
    return starting ??= attempt(launch).finally(() => { starting = undefined; });
  }
  function close(): Promise<void> {
    clearTimeout(retry);
    return closing ??= (async () => {
      await starting;
      try { await current?.shutdown('the station is stopping'); }
      finally { await pages.close(); }
    })();
  }
  return { ...pages, start, close, engine: () => current };
}
