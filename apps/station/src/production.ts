import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createBus } from '@polyforge/events';
import { engineDownText, engineRetryMs, engineRetrySoonMs } from '@polyforge/execution';
import { errorText } from '@polyforge/kernel';
import { pfEnv } from '@polyforge/contract/host';
import { createClaudeAdapter, createHarnesses, createPiAdapter } from '@polyforge/session/service';
import { piVariables, type Config } from '@polyforge/settings/service';
import { assembleCalls } from './assemble.ts';
import { createEngine, EngineRefusal, type EngineHost, type EngineLaunch, type EngineOptions } from './engine/index.ts';
import { createStation } from './station.ts';

function maintenance(state: string) {
  try { return !!lstatSync(join(state, 'host', 'host-op.json'), { throwIfNoEntry: false }); }
  catch { return true; }
}

/** Pages stay available for repairs even when a connection refuses startup. */
export function production(config: Config, launch: EngineLaunch | undefined, opts: EngineOptions, issue?: string) {
  const harnesses = createHarnesses(config);
  const piEnv = () => piVariables(config.state);
  const adapters = {
    pi: createPiAdapter(() => harnesses.executable('pi'), undefined, undefined, piEnv),
    claude: createClaudeAdapter(() => harnesses.executable('claude')),
  };
  let current: EngineHost | undefined;
  let down = issue ?? 'starting';
  let failures = 0;
  let retry: NodeJS.Timeout | undefined;
  let starting: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const direct = assembleCalls({ engine: () => current?.router ?? null, down: () => down, env: pfEnv() });
  config.pfCalls = { ...direct, async local(op, at, body, options) {
    const result = await direct.local(op, at, body, options);
    if (!current && ['config set', 'config unset', 'init'].includes(op)) schedule(engineRetrySoonMs);
    return result;
  } };
  config.engineDown = () => current ? undefined : engineDownText(down);
  if (launch) config.factoryWorkflows = resolve(opts.cwd, launch.workflowsDir || 'workflows');
  const pages = createStation(config, adapters, harnesses, createBus(), undefined, undefined, { launch, log: opts.log });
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
