import type { HostOpRun } from './state.ts';
import { OpError, type HostPlatform, type Outcome } from './operations.ts';

export interface AihubPlatform extends Pick<HostPlatform, 'now' | 'sleep' | 'hold' | 'isActive' | 'pause' | 'resume' | 'hubReady' | 'snapshotReady'> {
  stopHub(): Promise<void>;
  startHub(): Promise<void>;
  /** Idempotent: a finished restore of this operation is not repeated. */
  restoreSnapshot(version: string, name: string): Promise<void>;
  /** Moves the store and its snapshots into one quarantine entry, then initializes an empty store. */
  deleteStore(version: string): Promise<void>;
  clearQuarantine(): Promise<void>;
}

const reason = (error: unknown) => error instanceof OpError ? error.message : 'hostop-io';

export async function runAihubOp(run: HostOpRun, p: AihubPlatform, opts: { snapshot?: string; readyMs?: number } = {}): Promise<Outcome> {
  const initial = run.read();
  const { kind, from: version } = initial;
  if (!version || (kind !== 'aihub-restore' && kind !== 'aihub-delete' && kind !== 'aihub-clear') ||
      (kind === 'aihub-restore') !== !!opts.snapshot) throw new OpError('hostop-invalid-operation');
  const hub = async (fn: () => Promise<void>) => {
    const deadline = p.now() + 120_000;
    for (;;) {
      run.read();
      try { await fn(); run.read(); return; }
      catch (error) {
        run.read();
        if (reason(error) !== 'aihub-lock-held' || p.now() >= deadline) throw error;
        run.append({ ev: 'wait', detail: 'aihub-lock-held' });
        await p.sleep(1_000);
      }
    }
  };
  // The station is resumed only when it runs; a host whose station is down has nothing to pause.
  const resume = async () => { if (await p.isActive()) await p.resume(); };
  const steps: [string, () => Promise<void>][] = [
    ['aihub-check', async () => {
      if (opts.snapshot && !await p.snapshotReady(opts.snapshot)) throw new OpError('aihub-snapshot-missing');
    }],
    ['aihub-pause', async () => {
      for (;;) {
        const state = run.read();
        if (state.requestsClosed) return;
        const idle = !await p.isActive() || await p.pause();
        const { request } = run.read();
        if (idle || request) {
          if (!run.closeRequests(request)) continue;
          if (request === 'cancel') throw new OpError('cancelled');
          return;
        }
        run.append({ ev: 'wait', detail: 'host-busy' });
        await p.sleep(10_000);
      }
    }],
    ['aihub-stop', async () => { await p.hold(true); run.read(); await p.stopHub(); }],
    ['aihub-apply', () => hub(() => kind === 'aihub-restore' ? p.restoreSnapshot(version, opts.snapshot!) :
      kind === 'aihub-delete' ? p.deleteStore(version) : p.clearQuarantine())],
    ['aihub-start', async () => { await p.hold(false); run.read(); await p.startHub(); }],
    ['aihub-ready', async () => {
      const deadline = p.now() + (opts.readyMs ?? 60_000);
      while (!await p.hubReady()) {
        run.read();
        if (p.now() >= deadline) throw new OpError('hostop-readiness-timeout');
        run.append({ ev: 'wait', detail: 'aihub=false' });
        await p.sleep(1_000);
      }
    }],
    ['aihub-commit', resume],
  ];
  const cursor = initial.step === 'claim' ? 0 : steps.findIndex(([name]) => name === initial.step);
  if (cursor < 0) throw new OpError('hostop-invalid-step');
  try {
    for (const [name, action] of steps.slice(cursor)) {
      run.update({ step: name, phase: 'running' });
      run.append({ ev: 'start' });
      await action();
      run.append({ ev: 'done' });
    }
  } catch (error) {
    const code = reason(error);
    run.append({ ev: 'fail', code });
    const { step } = run.read();
    if (code === 'cancelled') {
      await resume();
      run.finish({ ev: 'rolled-back', code });
      return 'rolled-back';
    }
    // Before the stop nothing changed but the pause; after it the host stays held and the same operation is retried.
    if (step === 'aihub-pause') await resume().catch(() => {});
    else if (step !== 'aihub-check') run.update({ phase: 'stuck' });
    run.finish({ ev: 'failed', code, detail: code });
    return 'failed';
  }
  run.finish({ ev: 'committed' });
  return 'committed';
}
