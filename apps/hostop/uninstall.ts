import type { HostOpRun } from './state.ts';
import { OpError, type Outcome } from './operations.ts';

export interface UninstallPlatform {
  pause(): Promise<boolean>;
  resume(): Promise<void>;
  sleep(ms: number): Promise<void>;
  stop(): Promise<void>;
  /** Signs the built-in node out before its state directory goes (the Mac app's own node); its failure never blocks
   * the removal, and a host without a node simply has none. */
  logout?(): Promise<void>;
  /** False while an ordinary account's system files remain: only the root uninstall program can remove them. */
  removeSystem(): Promise<boolean>;
  removeFiles(): Promise<void>;
  /** Deletes the state directory, records included; workspaces live outside it and stay. */
  removeState(): Promise<void>;
}

export const needsSudo = 'needs-sudo';

/** 'needs-sudo' leaves the operation open without a terminal; the client runs the root program and resumes it. */
export async function runUninstall(run: HostOpRun, p: UninstallPlatform, opts: { deleteData?: boolean } = {}): Promise<Outcome | typeof needsSudo> {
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
    ['uninstall-system', async () => {
      if (!await p.removeSystem()) throw new OpError(needsSudo);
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
    if (code === needsSudo) {
      run.append({ ev: 'wait', code });
      return needsSudo;
    }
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
