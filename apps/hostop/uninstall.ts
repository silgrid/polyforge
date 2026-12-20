import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sync, type Account, type Command } from './linux.ts';
import { OpError, type Outcome } from './operations.ts';
import type { HostOpRun } from './state.ts';
import type { HostPaths, SupervisedServices } from './supervisor.ts';

export interface UninstallPlatform {
  pause(): Promise<boolean>;
  resume(): Promise<void>;
  sleep(ms: number): Promise<void>;
  stop(): Promise<void>;
  /** Signs the built-in node out before its state directory goes (the Mac app's own node); its failure never blocks
   * the removal, and a host without a node simply has none. */
  logout?(): Promise<void>;
  removeFiles(): Promise<void>;
  /** Deletes the state directory, records included; workspaces live outside it and stay. */
  removeState(): Promise<void>;
}

const parse = (value: string): unknown => { try { return JSON.parse(value); } catch { return null; } };
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Shared uninstall actions; the platform supplies its port reader and optional logout. */
export function uninstallActions(account: Account, layout: HostPaths, version: string,
  cmd: Command, services: SupervisedServices, port: () => number): Omit<UninstallPlatform, 'logout'> {
  const host = join(layout.state, 'host');
  const configFlag = '--config', socketFlag = '--socket';
  const flags = [configFlag, join(layout.state, 'config', 'config.toml'), socketFlag, join(layout.state, 'engine', 'daemon.sock')];
  const pf = async (action: 'pause' | 'resume') => {
    const r = await cmd(join(layout.install, 'releases', version, 'bin/pf'), [...flags, '--json', action, '--host'], account.home);
    const reply = object(parse(r.stdout));
    if (r.code || reply.paused !== (action === 'pause')) throw new OpError(`hostop-${action}-failed`);
    return reply;
  };
  return {
    sleep,
    async pause() {
      if (!await services.isActive(port())) return true;
      const { idle } = await pf('pause');
      if (typeof idle !== 'boolean') throw new OpError('hostop-pause-failed');
      return idle;
    },
    async resume() { if (await services.isActive(port())) await pf('resume'); },
    async stop() {
      writeFileSync(join(host, 'hold'), '', { flag: 'a', mode: 0o600 });
      sync(host);
      await services.stop(port());
    },
    async removeFiles() {
      rmSync(layout.entry, { force: true });
      rmSync(layout.install, { recursive: true, force: true });
    },
    async removeState() { rmSync(layout.state, { recursive: true, force: true }); },
  };
}

export async function runUninstall(run: HostOpRun, p: UninstallPlatform, opts: { deleteData?: boolean } = {}): Promise<Outcome> {
  const initial = run.read();
  if (initial.kind !== 'uninstall' || !initial.from) throw new OpError('hostop-invalid-operation');
  const steps = [
    ['uninstall-pause', async () => {
      for (;;) {
        const state = run.read();
        if (state.requestsClosed) return;
        const idle = await p.pause();
        const { request } = run.read();
        if (idle || request) {
          if (!run.closeRequests(request)) continue;
          return;
        }
        run.append({ ev: 'wait', detail: 'host-busy' });
        await p.sleep(10_000);
      }
    }],
    ['uninstall-stop', async () => {
      // While the node still runs, sign it out once so the state data removal drops its login too; failure is tolerated.
      if (opts.deleteData) await p.logout?.().catch(() => {});
      await p.stop();
    }],
    ['uninstall-files', () => p.removeFiles()],
  ] as const;
  const cursor = initial.step === 'claim' ? 0 : steps.findIndex(([name]) => name === initial.step);
  if (cursor < 0 && initial.step !== 'uninstall-cancel') throw new OpError('hostop-invalid-step');
  let cancelled = initial.step === 'uninstall-cancel';
  try {
    if (!cancelled) for (const [name, action] of steps.slice(cursor)) {
      run.update({ step: name, phase: 'running' });
      run.append({ ev: 'start' });
      await action();
      if (name === 'uninstall-pause' && run.read().request === 'cancel') {
        run.update({ step: 'uninstall-cancel', phase: 'rolling-back' });
        cancelled = true;
        break;
      }
      run.append({ ev: 'done' });
    }
    if (cancelled) { run.read(); await p.resume(); }
  } catch (error) {
    const code = error instanceof OpError ? error.message : 'hostop-uninstall-io';
    // Nothing has changed before the services stop, so a failed pause stays retryable as a new operation.
    if (run.read().step !== 'uninstall-pause') run.update({ phase: 'stuck' });
    run.finish({ ev: 'failed', code });
    return 'failed';
  }
  if (cancelled) {
    run.finish({ ev: 'rolled-back', code: 'cancelled' });
    return 'rolled-back';
  }
  run.finish({ ev: 'committed' });
  // Always the last step: it removes the records an interrupted uninstall would resume from.
  if (opts.deleteData) await p.removeState();
  return 'committed';
}
