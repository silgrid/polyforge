// main.ts — the station's dev entry (polyforge#286 dev.29 E6, F20): `node --conditions=source
// packages/pf-station/src/main.ts <engine flags>` runs one station in this process (it holds the socket itself: R0's
// engineHost judges the listener by pid, so never fork). The flags are R0's vocabulary (engine/launch.ts).
// Go: internal/polyforge/daemon/main.go Main.
//
// SIGTERM/SIGINT run the shutdown once (a second signal falls back to the default disposition, Go's one-shot).
// Exit codes: engine/host.ts ENGINE_EXIT.

import { homedir } from 'node:os';
import { ENGINE_EXIT, EngineRefusal, createEngine } from './engine/host.ts';
import { EngineUsageError, parseEngineArgs, type EngineLaunch } from './engine/launch.ts';
import { errorText } from '@polyforge/pf-core/errors';

/** The dev entry's process-level inputs. */
export interface MainIO {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  cwd: string;
  stderr: { write(s: string): unknown };
  /** installs the shutdown signal handlers (default: SIGTERM/SIGINT on process; tests pass a stub) */
  onSignal?: (handler: (signal: NodeJS.Signals) => void) => () => void;
}

/** Go signal.Notify(SIGTERM, SIGINT) with the one-shot Stop after the first delivery. */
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

/** Node's signal numbers for the cause line (Go "signal: terminated (signal 15)"). */
const SIGNAL_TEXT: Readonly<Record<string, string>> = { SIGTERM: 'terminated (signal 15)', SIGINT: 'interrupt (signal 2)' };

/** Runs one station: parse, refuse inside a step, createEngine, start, wait for the end. Answers the exit code. */
export async function main(argv: readonly string[], io: MainIO): Promise<number> {
  const log = (line: string): void => void io.stderr.write(`${line}\n`);
  // a station reads the Cells' AIHub keys and talks to AIHub with them: never from inside a workflow step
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
    host = await createEngine(launch, { env: io.env, home: io.home, cwd: io.cwd, log });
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
  // Go's Main returning ends the process: nothing the run left (a detached step agent is its own session) holds it
  process.exit(code);
}
