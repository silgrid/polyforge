import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createBus } from '@polyforge/events';
import { engineDownText, engineRetryMs, engineRetrySoonMs } from '@polyforge/execution';
import { parseHostOpState } from '@polyforge/host';
import { errorText } from '@polyforge/kernel';
import { pfEnv } from './assemble.ts';
import { configFile, defaultConfigPath } from '@polyforge/settings';
import { createAntigravityAdapter, createClaudeAdapter, createCodexAdapter, createPiAdapter, piMcpServers, type Adapter, type Harness } from '@polyforge/session/host';
import { agyManifestUrl, createAgyInstaller, createHarnesses } from '@polyforge/host/host';
import { piVariables, type Config } from '@polyforge/settings/host';
import { assembleCalls } from './assemble.ts';
import { createEngine, EngineRefusal, type EngineHost, type EngineLaunch, type EngineOptions } from './engine/index.ts';
import { hostDataDir } from './engine/station.ts';
import { customWorkflowsDir } from '@polyforge/workflow/host';
import { createStation, workspaceRootsOf } from './station.ts';

function maintenance(state: string) {
  try { return parseHostOpState(readFileSync(join(state, 'host', 'host-op.json'), 'utf8')).kind !== 'readdress'; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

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
    pi: createPiAdapter(() => harnesses.executable('pi'), undefined, undefined, piEnv, roots, () => Object.keys(piMcpServers()).length > 0),
    claude: createClaudeAdapter(() => harnesses.executable('claude'), config.state),
    antigravity: createAntigravityAdapter(() => harnesses.executable('antigravity'), config.state, () => harnesses.ready('antigravity')),
    codex: createCodexAdapter(() => harnesses.executable('codex'), config.state, () => harnesses.ready('codex')),
  };
  if (launch) {
    config.factoryWorkflows = resolve(opts.cwd, launch.workflowsDir || 'workflows');
    config.customWorkflows = customWorkflowsDir(hostDataDir(launch, opts));
  }
  const pages = createStation({ config, adapters, harnesses, bus: createBus(), runtime: { launch, log: opts.log, env: opts.env } });
  const stopEventPrune = pages.services.events.startDailyPrune();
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
      if (closing) return;
      await pages.services.automations.start({ socket: engine.socket, configDir: dirname(configPath) });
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
      pages.services.sessions.stopTimers();
      pages.services.sessions.stopListeners();
      stopEventPrune();
      await pages.services.mailbox.close();
      if (pages.services.slots.snapshot().paused || maintenance(config.state)) pages.services.leaveGoOn();
      await starting;
      await pages.services.automations.stop();
      try { await current?.shutdown('the station is stopping'); }
      finally { await pages.close(); }
    })();
  }
  return { ...pages, start, close, engine: () => current };
}
