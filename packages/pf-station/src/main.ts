// main.ts — the station's dev entry (polyforge#286 dev.29 E6, F20): `node --conditions=source
// packages/pf-station/src/main.ts <engine flags>` runs one station in this process (it holds the socket itself: R0's
// engineHost judges the listener by pid, so never fork). The flags are R0's vocabulary (engine/launch.ts).
// Go: internal/polyforge/daemon/main.go Main.
//
// SIGTERM/SIGINT run the shutdown once (a second signal falls back to the default disposition, Go's one-shot).
// Exit codes: engine/host.ts ENGINE_EXIT.

/** The dev entry's process-level inputs. */
export interface MainIO {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  cwd: string;
  stderr: { write(s: string): unknown };
  /** installs the shutdown signal handlers (default: SIGTERM/SIGINT on process; tests pass a stub) */
  onSignal?: (handler: (signal: NodeJS.Signals) => void) => () => void;
}

/** Runs one station: parse, refuse inside a step, createEngine, start, wait for the end. Answers the exit code. */
export async function main(argv: readonly string[], io: MainIO): Promise<number> {
  void argv, io;
  throw new Error('unimplemented: main');
}
