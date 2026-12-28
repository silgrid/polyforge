import type { HostOpRun } from './state.ts';
import { OpError, type HostPlatform, type Outcome } from './operations.ts';

export interface ReaddressPlatform extends Pick<HostPlatform, 'now' | 'sleep' | 'pageReady'> {
  readdressApply(address: string, rotateCert: boolean): Promise<void>;
  readdressRestart(): Promise<void>;
}

const reason = (error: unknown) => error instanceof OpError ? error.message : 'hostop-io';

/**
 * The station's brief restart interrupts the engine like a crash restart does, so there is no pause and no commit step.
 */
export async function runReaddressOp(run: HostOpRun, p: ReaddressPlatform,
  opts: { address: string; rotateCert?: boolean; readyMs?: number }): Promise<Outcome> {
  const initial = run.read();
  if (initial.kind !== 'readdress') throw new OpError('hostop-invalid-operation');
  const steps: [string, () => Promise<void>][] = [
    ['readdress-apply', () => p.readdressApply(opts.address, opts.rotateCert === true)],
    ['readdress-restart', () => p.readdressRestart()],
    ['readdress-ready', async () => {
      const deadline = p.now() + (opts.readyMs ?? 60_000);
      while (!await p.pageReady()) {
        run.read();
        if (p.now() >= deadline) throw new OpError('hostop-readiness-timeout');
        run.append({ ev: 'wait', detail: 'page=false' });
        await p.sleep(1_000);
      }
    }],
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
    // Never stuck: every step can run again, so the next save is a new operation and nothing else is refused meanwhile.
    run.finish({ ev: 'failed', code, detail: code });
    return 'failed';
  }
  run.finish({ ev: 'committed' });
  return 'committed';
}
