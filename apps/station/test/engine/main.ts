// Usage: node --conditions=source apps/station/test/engine/main.ts <engine flags>. Never forks: the socket's listener is judged by pid.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { ENGINE_EXIT, EngineRefusal, createEngine } from '../../src/engine/host.ts';
import { EngineUsageError, parseEngineArgs, type EngineLaunch } from '../../src/engine/launch.ts';
import { errorText } from '@polyforge/kernel';
import { owner, type StationServices } from '../../src/services.ts';
import { headless } from './headless.ts';

export interface MainIO {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  cwd: string;
  stderr: { write(s: string): unknown };
  onSignal?: (handler: (signal: NodeJS.Signals) => void) => () => void;
}

function processSignals(handler: (signal: NodeJS.Signals) => void): () => void {
  const sigs: NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];
  const stop = (): void => {
    for (const s of sigs) process.off(s, once);
  };
  const once = (s: NodeJS.Signals): void => {
    stop();
    handler(s);
  };
  for (const s of sigs) process.on(s, once);
  return stop;
}

function pages({ sessions }: StationServices, cwd: string, log: (line: string) => void): void {
  const server = createServer((req, res) => {
    const opened = req.url === '/api/agent/new' ? sessions.start(owner, { cwd, harness: 'pi' }).then(({ id }) => ({ sessionId: id })) : Promise.resolve({});
    void opened.catch(error => ({ error: errorText(error) })).then(body => res.end(JSON.stringify(body)));
  });
  server.listen(0, '127.0.0.1', () => { log(`Workstation listening on 127.0.0.1:${(server.address() as AddressInfo).port}`); });
}

const SIGNAL_TEXT: Readonly<Record<string, string>> = { SIGTERM: 'terminated (signal 15)', SIGINT: 'interrupt (signal 2)' };

export async function main(argv: readonly string[], io: MainIO): Promise<number> {
  const log = (line: string): void => void io.stderr.write(`${line}\n`);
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
  const opts = { env: io.env, home: io.home, cwd: io.cwd, log };
  const services = headless(launch, opts);
  let host;
  try {
    host = await createEngine(launch, opts, services);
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
      pages(services, io.cwd, log);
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
  process.exit(code);
}
