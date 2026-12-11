import type { HostOpRun } from './state.ts';
import { OpError, type Outcome } from './operations.ts';

export interface UninstallPlatform {
  preflight(): Promise<void>;
  pause(): Promise<boolean>;
  resume(): Promise<void>;
  sleep(ms: number): Promise<void>;
  stop(): Promise<void>;
  removeUnits(): Promise<void>;
  removeServe(note: (code: string) => void): Promise<void>;
  removeEntry(): Promise<void>;
  retireInstallation(): Promise<void>;
}

export const retireStep = 'retire-installation';
export const residual = 'hostop-installation-retained';

export async function runUninstall(run: HostOpRun, p: UninstallPlatform): Promise<Outcome> {
  const initial = run.read();
  if (initial.kind !== 'uninstall' || !initial.from) throw new OpError('hostop-invalid-operation');
  const steps = [
    ['uninstall-preflight', () => p.preflight()],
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
    ['uninstall-stop', () => p.stop()],
    ['uninstall-units', () => p.removeUnits()],
    ['uninstall-serve', () => p.removeServe(code => run.append({ ev: 'skip', code }))],
    ['uninstall-entry', () => p.removeEntry()],
    [retireStep, () => p.retireInstallation()],
  ] as const;
  const cursor = initial.step === 'claim' ? 0 : steps.findIndex(([name]) => name === initial.step);
  if (cursor < 0 && initial.step !== 'uninstall-cancel') throw new OpError('hostop-invalid-step');
  let cancelled = initial.step === 'uninstall-cancel';
  try {
    if (!cancelled) for (const [name, action] of steps.slice(cursor)) {
      run.update({ step: name, phase: 'running' });
      run.append({ ev: 'start' });
      await action();
      const after = run.read();
      if (name === 'uninstall-pause' && after.request === 'cancel') {
        run.update({ step: 'uninstall-cancel', phase: 'rolling-back' });
        cancelled = true;
        break;
      }
      run.append({ ev: 'done' });
    }
    if (cancelled) { run.read(); await p.resume(); }
  } catch (error) {
    const state = run.read();
    const code = error instanceof OpError ? error.message : 'hostop-uninstall-io';
    if (state.step !== 'uninstall-preflight') run.update({ phase: 'stuck' });
    run.finish({ ev: 'failed', code });
    return 'failed';
  }
  if (cancelled) {
    run.finish({ ev: 'rolled-back', code: 'cancelled' });
    return 'rolled-back';
  }
  // The renamed bundle is the replay entry until the terminal is durable.
  run.finish({ ev: 'committed', code: residual, detail: 'inactive installation retained; no data removed' });
  return 'committed';
}
