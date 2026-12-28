// An engine without pages: `node --conditions=source apps/station/test/engine/main.ts <engine flags>`. It never forks:
// the engine host judges the socket's listener by pid.

import { homedir } from 'node:os';
import { ENGINE_EXIT, EngineRefusal, createEngine } from '../../src/engine/host.ts';
import { EngineUsageError, parseEngineArgs, type EngineLaunch } from '../../src/engine/launch.ts';
import { errorText } from '@polyforge/kernel';
import { headless } from './headless.ts';

export interface MainIO {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  cwd: string;
  stderr: { write(s: string): unknown };
  /** Tests pass a stub. */
  onSignal?: (handler: (signal: NodeJS.Signals) => void) => () => void;
}

function processSignals(handler: (signal: NodeJS.Signals) => void): () => void {
  const sigs: NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];
  const stop = (): void => {
    for (const s of sigs) process.off(s, once);
  };
  const once = (s: NodeJS.Signals): void => {
    stop(); // one shot: a second signal takes the default disposition and aborts the waits hard
    handler(s);
  };
  for (const s of sigs) process.on(s, once);
  return stop;
}

const SIGNAL_TEXT: Readonly<Record<string, string>> = { SIGTERM: 'terminated (signal 15)', SIGINT: 'interrupt (signal 2)' };

export async function main(argv: readonly string[], io: MainIO): Promise<number> {
  const log = (line: string): void => void io.stderr.write(`${line}\n`);
  // A station reads the Cells' AIHub keys and talks to AIHub with them: never from inside a workflow step.
  if (io.env['PF_WI_ID'] && io.env['PF_DAEMON_ID']) {
    log('pf daemon: refused inside a workflow step (PF_WI_ID and PF_DAEMON_ID are set): only a human\'s session runs the daemon');
    return ENGINE_EXIT.FAILURE;
  }
  let launch: EngineLaunch;
  try {
    launch = parseEngineArgs(argv);
  } catch (err) {
    if (err instanceof EngineUsageError) {
      log(err.message);
      return ENGINE_EXIT.USAGE;
    }
    throw err;
  }
  let host;
  try {
    const opts = { env: io.env, home: io.home, cwd: io.cwd, log };
    host = await createEngine(launch, opts, headless(launch, opts));
  } catch (err) {
    if (err instanceof EngineRefusal) {
      log(`pf daemon: refusing to start: ${err.message}`);
      return err.exitCode;
    }
    throw err;
  }
  const stopSignals = (io.onSignal ?? processSignals)((s) => {
    void host.shutdown(`signal: ${SIGNAL_TEXT[s] ?? s}`);
  });
  try {
    try {
      await host.start();
    } catch (err) {
      if (err instanceof EngineRefusal) {
        log(`pf daemon: ${err.message}`);
        return err.exitCode;
      }
      log(`pf daemon: ${errorText(err)}`);
      return ENGINE_EXIT.FAILURE;
    }
    return await host.done;
  } finally {
    stopSignals();
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), { env: process.env, home: homedir(), cwd: process.cwd(), stderr: process.stderr });
  // Nothing the run left (a detached step agent is its own session) may hold the process.
  process.exit(code);
}
