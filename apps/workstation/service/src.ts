import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine, EngineRefusal, EngineUsageError, parseEngineArgs } from '@polyforge/pf-station/engine';
import type { EngineHost, EngineLaunch } from '@polyforge/pf-station/engine';
import { readConfig } from './config.ts';
import { createHarnesses } from './harnesses.ts';
import { piVariables } from './harness-env.ts';
import { withUserBin } from './user-bin.ts';
import { componentsMissingPrefix, engineDownText, engineRetryMs, engineRetrySoonMs } from './engine-state.ts';
import { createStationPf, pfEnv } from './station-pf.ts';
import { createStation } from './station.ts';
import { stationPreflight } from './station-preflight.ts';
import { dataDir, defaultConfigPath } from '@polyforge/pf-core/config';
import { errorText } from '@polyforge/pf-core/errors';
import { bindNativeAihub } from './native-aihub.ts';

/**
 * The station's engine in this process (polyforge#286 dev.29 F1, plan-arch §1): the launcher's flags (--config,
 * --data-dir, --workflows-dir, …: E6's launch vocabulary), its socket bound by start(). A start the engine refuses
 * (EngineRefusal: a configuration only the operator can fix) leaves the station serving its pages — the settings that
 * fix it among them — with every pf call answering why, and the engine is tried again after 30 s, doubling to 5 min,
 * and 1 s after a configuration write (engine-state.ts; the launcher serves the pages degraded meanwhile). An engine
 * that stops on its own ends the station, which the launcher restarts (crash equals shutdown).
 */
async function startEngine(launch: EngineLaunch, harnesses: ReturnType<typeof createHarnesses>, config: ReturnType<typeof readConfig>, signal: AbortSignal, onStopped: (code: number) => void): Promise<{ engine: EngineHost } | { down: string }> {
  // The engine's environment: the station's (its secrets already removed), ~/.local/bin first on PATH so the steps it
  // spawns find the tools the owner installed there.
  const env = withUserBin({ ...process.env });
  try {
    if (config.native) {
      await bindNativeAihub(config.state, config.native.release.version, defaultConfigPath(env), dataDir(homedir(), env), signal);
      signal.throwIfAborted();
    }
    // GET /status?harnesses=1 answers each Cell's harness facts from the station's own probes (harnesses.ts statuses).
    const engine = await createEngine(launch, { env, home: homedir(), cwd: process.cwd(), log: line => process.stderr.write(`${line}\n`),
      harnesses: cell => harnesses.statuses(cell),
      // 设置 › Harness › 环境变量: every pi step and pi task carries the owner's Pi variables, read at its start.
      piEnv: () => piVariables(config.state),
      hostPausedOnStart: () => config.native !== undefined && hostOperationPresent(config.state) });
    await engine.start();
    void engine.done.then(onStopped);
    return { engine };
  } catch (error) {
    const message = errorText(error);
    process.stderr.write(`${error instanceof EngineRefusal ? 'pf daemon: refusing to start: ' : 'pf daemon: '}${message}\n`);
    return { down: message };
  }
}

async function main(): Promise<void> {
  let config: ReturnType<typeof readConfig>;
  let launch: EngineLaunch | undefined;
  let launchIssue: string | undefined;
  const args = process.argv.slice(2);
  const releaseRoot = args.length === 0 && basename(process.argv[1] ?? '') === 'station.mjs' ?
    fileURLToPath(new URL('../', import.meta.url)) : undefined;
  try { launch = parseEngineArgs(args); }
  catch (error) {
    if (error instanceof EngineUsageError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 2;
      return;
    }
    launchIssue = errorText(error);
  }
  try {
    // In a Bundle the station runs from <release>/station, whose skills/polyforge is pf's routing skill (session-skills.ts);
    // run from source there is none and nothing is linked.
    if (releaseRoot && launch) launch = { ...launch, workflowsDir: join(releaseRoot, 'workflows') };
    config = { ...readConfig(process.env, releaseRoot), skill: fileURLToPath(new URL('./skills/polyforge', import.meta.url)),
      workflowAuthorExtension: fileURLToPath(new URL('./pi-extensions/workflow-author/index.ts', import.meta.url)),
      ociFixup: fileURLToPath(new URL('./adapters/oci-fixup.mjs', import.meta.url)),
      // resolved as the engine resolves it (createEngine's cwd, the same default)
      ...(launch ? { factoryWorkflows: resolve(process.cwd(), launch.workflowsDir !== '' ? launch.workflowsDir : 'workflows') } : {}) };
  }
  catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Invalid workstation configuration.'}\n`);
    process.exitCode = 1;
    return;
  }
  // The precondition reads the environment the image started the station with, before the deletions below. Both are
  // transition code for older apps and images: delete at the v0.3.0 release (station-preflight.ts).
  const stationIssue = config.native ? undefined : stationPreflight(config.state);
  if (stationIssue) config.stationIssue = stationIssue;
  // Runtime children must never inherit the station login secret. Pi and Claude keep their configuration in the
  // default ~/.pi/agent and ~/.claude: no child may be pointed elsewhere by an outdated image's variables.
  delete process.env.PF_STATION_PASSWORD;
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  const [{ createPiAdapter }, { createClaudeAdapter }] = await Promise.all([import('./adapters/pi.ts'), import('./adapters/claude.ts')]);
  const harnesses = createHarnesses(config);
  const adapters = {
    // 设置 › Harness › 环境变量: the owner's Pi variables, read at each start (Claude Code reads its own settings.json).
    pi: createPiAdapter(() => harnesses.executable('pi'), undefined, undefined, () => piVariables(config.state)),
    claude: createClaudeAdapter(() => harnesses.executable('claude')),
  };
  // pf in this process (station-pf.ts): the engine's Router once it serves; until then, and when it is down, each call
  // that needs it refuses that the engine is not running.
  let engine: EngineHost | undefined;
  let down: string | undefined = launchIssue ?? 'starting';
  let failures = 0;
  let retry: NodeJS.Timeout | undefined;
  let attempting = false;
  let stopping = false;
  const startup = new AbortController();
  const direct = createStationPf({ engine: () => engine?.router ?? null, down: () => down, env: pfEnv() });
  // A configuration the pages wrote while the engine is down may be what kept it down: try again in a second.
  config.pfCalls = {
    ...direct,
    async local(op, at, body, options) {
      const result = await direct.local(op, at, body, options);
      if (!engine && configWrites.has(op)) schedule(engineRetrySoonMs);
      return result;
    },
  };
  config.engineDown = () => engine ? undefined : engineDownText(down);
  let station: ReturnType<typeof createStation>;
  try { station = createStation(config, adapters, harnesses); }
  catch { throw new Error('Could not open workstation session state.'); }
  const { server, close } = station;
  station.onComponentsSettled(() => { if (down?.startsWith(componentsMissingPrefix)) schedule(engineRetrySoonMs); });
  // One stop: the engine first refuses new work and drains in its W72 order, the pages close beside it.
  const stop = async (cause: string) => {
    if (stopping) return;
    stopping = true;
    startup.abort();
    clearTimeout(retry);
    await Promise.all([engine?.shutdown(cause), close()]);
  };
  /** The engine's next start in MS (a sooner one replaces a later); none once it runs, while it starts, or stopping. */
  function schedule(ms: number) {
    if (!launch || engine || attempting || stopping) return;
    clearTimeout(retry);
    retry = setTimeout(() => void attempt(), ms);
  }
  async function attempt() {
    if (!launch || engine || attempting || stopping) return;
    attempting = true;
    retry = undefined;
    // Without the default system packages (git, python3, …) the engine would claim work it cannot do: it waits for
    // them, and an install that ends tries again at once.
    const missing = config.native ? undefined : await station.components().catch(() => undefined);
    if (missing) {
      attempting = false;
      down = missing;
      failures += 1;
      schedule(engineRetryMs(failures));
      return;
    }
    const started = await startEngine(launch, harnesses, config, startup.signal, code => {
      engine = undefined;
      down = `stopped with exit code ${code}`;
      if (code !== 0) process.exitCode = code;
      void stop('the engine stopped');
    });
    attempting = false;
    if ('engine' in started) {
      if (stopping) return void started.engine.shutdown('the station is stopping');
      engine = started.engine;
      down = undefined;
      failures = 0;
      return;
    }
    down = started.down;
    failures += 1;
    schedule(engineRetryMs(failures));
  }
  process.once('SIGINT', () => void stop('SIGINT'));
  process.once('SIGTERM', () => void stop('SIGTERM'));
  const listeners = [server, ...(station.previewServer ? [station.previewServer] : [])];
  try {
    await Promise.all(listeners.map((listener, offset) => new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(config.port + offset, config.host, resolve);
    })));
  } catch {
    process.stderr.write('Could not listen on the configured workstation address.\n');
    process.exitCode = 1;
    await stop('the workstation address is taken');
    return;
  }
  process.stdout.write(`Workstation listening on ${config.host}:${config.port}\n`);
  await attempt();
}

function hostOperationPresent(state: string): boolean {
  try { return lstatSync(join(state, 'host', 'host-op.json'), { throwIfNoEntry: false }) !== undefined; }
  catch { return true; }
}

/** The pf calls that write the Host or a Cell file (Settings' configuration edits, a workspace's init). */
const configWrites: ReadonlySet<string> = new Set(['config set', 'config unset', 'init']);

void main().catch(() => {
  process.stderr.write('Could not start the workstation service.\n');
  process.exitCode = 1;
});
