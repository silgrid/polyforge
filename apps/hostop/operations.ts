import { createHash } from 'node:crypto';
import { healthChecks } from '@polyforge/contract';
import type { HostOpRun } from './state.ts';

export class OpError extends Error {}
export type Outcome = 'committed' | 'rolled-back' | 'failed';
export type RestorePurpose = 'manual' | 'automatic';

export interface HostPlatform {
  now(): number;
  sleep(ms: number): Promise<void>;
  preflight(from: string, to: string, rollbackSnapshot?: string): Promise<void>;
  installFiles(): Promise<void>;
  current(): string;
  hold(enabled: boolean): Promise<void>;
  stop(): Promise<void>;
  start(): Promise<void>;
  select(version: string): Promise<void>;
  /** The install's node login: no-op outside a remote install; `note` carries the login link ("auth-url=…"). */
  tailscaleLogin(note: (detail: string) => void): Promise<void>;
  isActive(): Promise<boolean>;
  pause(): Promise<boolean>;
  resume(): Promise<void>;
  hasData(): boolean;
  init(version: string): Promise<void>;
  snapshotReady(name: string): Promise<boolean>;
  snapshot(version: string, name: string): Promise<void>;
  schema(version: string): Promise<'current' | 'pending' | 'newer'>;
  migrate(version: string): Promise<void>;
  restore(version: string, name: string, purpose: RestorePurpose): Promise<void>;
  finishInterruptedRestore(version: string, name: string): Promise<void>;
  publish(): Promise<void>;
  pageReady(): Promise<boolean>;
  authReady(): Promise<boolean>;
  socketReady(version: string): Promise<boolean>;
  /** The station's own line saying why its engine is not coming up (its journal's last `pf daemon:` refusal), when it has one. */
  stationIssue?(): Promise<string | undefined>;
  /** A failed install's teardown, after stop: disable the host's own service units; a rerun's install-files step enables them again. */
  disableUnits?(): Promise<void>;
  hubReady(): Promise<boolean>;
  restartIdentity(): Promise<string | null>;
  recordPrevious(from: string, to: string, snapshot: string): Promise<void>;
  /** The client's record of a version unpacked and waiting for a click; once that version runs, nothing waits. */
  dropPrepared(version: string): void;
}

type Step = [name: string, action: () => Promise<void>];
const reason = (error: unknown) => error instanceof OpError ? error.message : 'hostop-io';

export async function runLifecycle(run: HostOpRun, p: HostPlatform, opts: { rollbackSnapshot?: string; verifyMs?: number } = {}): Promise<Outcome> {
  const initial = run.read();
  const { kind, to, id } = initial;
  const from = initial.from ?? '';
  if (!to || (kind !== 'install' && kind !== 'upgrade' && kind !== 'rollback')) throw new OpError('hostop-invalid-operation');
  const { rollbackSnapshot } = opts;
  const stamp = new Date(initial.startedAt).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const suffix = createHash('sha256').update(id).digest('hex').slice(0, 12);
  const snapName = `${stamp}-${suffix}-${from || to}-to-${to}`;

  const finish = (ev: Outcome, code?: string) => {
    run.finish({ ev, ...(code ? { code, detail: code } : {}) });
    return ev;
  };
  const step = async ([name, action]: Step) => {
    run.read();
    run.update({ step: name });
    run.append({ ev: 'start' });
    await action();
    run.read();
    run.append({ ev: 'done' });
  };
  const sequence = async (steps: Step[], cursor: string) => {
    const index = cursor && cursor !== 'claim' ? steps.findIndex(([name]) => name === cursor) : 0;
    if (index < 0) throw new OpError('hostop-invalid-step');
    for (const entry of steps.slice(index)) await step(entry);
  };
  const stop = async () => { await p.hold(true); run.read(); await p.stop(); };
  const start = async () => { await p.hold(false); run.read(); await p.start(); };
  const hub = async <T>(fn: () => Promise<T>): Promise<T> => {
    const deadline = p.now() + 120_000;
    for (;;) {
      run.read();
      try { const result = await fn(); run.read(); return result; }
      catch (error) {
        run.read();
        if (reason(error) !== 'aihub-lock-held' || p.now() >= deadline) throw error;
        run.append({ ev: 'wait', detail: 'aihub-lock-held' });
        await p.sleep(1_000);
      }
    }
  };
  const verify = async (version: string) => {
    const deadline = p.now() + (opts.verifyMs ?? 60_000);
    let stable: { identity: string; since: number } | undefined;
    while (p.now() <= deadline) {
      run.read();
      const before = await p.restartIdentity();
      const probes = await Promise.all(healthChecks.hostop.map(key => key === 'socketReady' ? p[key](version) : p[key]()));
      const after = await p.restartIdentity();
      run.read();
      const now = p.now();
      if (now > deadline) break;
      if (!before || before !== after || !probes.every(Boolean)) stable = undefined;
      else {
        if (stable?.identity !== after) stable = { identity: after, since: now };
        if (now - stable.since >= 5_000) return;
      }
      run.append({ ev: 'wait', detail: stable ? `stable-ms-remaining=${5_000 - (now - stable.since)}` :
        `page=${probes[0]} auth=${probes[1]} socket=${probes[2]} aihub=${probes[3]} services=${!!after}` });
      await p.sleep(Math.min(1_000, deadline - now + 1));
    }
    // A bare timeout hides the cause; the station's own refusal line names the holder of the socket, the lock or the layout.
    const issue = await p.stationIssue?.().catch(() => undefined);
    if (issue) run.append({ ev: 'wait', detail: issue });
    throw new OpError('hostop-readiness-timeout');
  };
  const commit = async (version: string, replay: boolean) => {
    // A crash after resume may have let work in; this checkpoint only goes forward.
    if (replay) await verify(version);
    run.read();
    await p.resume();
  };
  const recovery = async (code: string) => {
    const cursor = run.read().step;
    try {
      if (cursor === 'cancel') {
        await step(['cancel', async () => { await p.resume(); }]);
      } else {
        await sequence([
          ['undo-stop', stop],
          ['undo-select', async () => { await p.select(from); }],
          ['undo-data', async () => {
            const s = run.read();
            if (!s.touched) return;
            if (!s.snapshot || !await p.snapshotReady(s.snapshot)) throw new OpError('aihub-restore-required');
            if (kind === 'rollback' && rollbackSnapshot) await hub(() => p.finishInterruptedRestore(to, rollbackSnapshot));
            await hub(() => p.restore(from, s.snapshot!, 'automatic'));
          }],
          ['undo-start', start],
          ['undo-verify', () => verify(from)],
          ['undo-commit', () => commit(from, cursor === 'undo-commit')],
        ], cursor);
      }
    } catch (error) {
      const s = run.read();
      if (s.step !== 'undo-commit' && s.step !== 'cancel') {
        const retryStep = s.step === 'undo-verify' || s.step === 'undo-start' ? 'undo-start' : 'undo-stop';
        run.update({ phase: 'stuck', step: retryStep });
        await stop().catch(() => {});
        run.read();
      } else run.update({ phase: 'stuck' });
      return finish('failed', reason(error));
    }
    return finish('rolled-back', code);
  };

  if (initial.step === 'cancel' || initial.step?.startsWith('undo-')) return recovery(initial.step === 'cancel' ? 'cancelled' : 'rollback-resumed');
  const steps: Step[] = [
    ['preflight', async () => {
      await p.preflight(from, to, rollbackSnapshot);
      if (kind === 'rollback' && (!rollbackSnapshot || !await p.snapshotReady(rollbackSnapshot))) throw new OpError('aihub-snapshot-missing');
    }],
    ['host-files', async () => { if (kind === 'install') await p.installFiles(); }],
    ['pause', async () => {
      const alreadyStopped = !from || (kind === 'install' && !await p.isActive());
      for (;;) {
        const state = run.read();
        const idle = alreadyStopped || (state.requestsClosed && state.request !== 'cancel') || await p.pause();
        const request = run.read().request;
        if (request === 'cancel' || idle || request === 'force') {
          if (!run.closeRequests(request)) continue;
          if (request === 'cancel') throw new OpError(alreadyStopped ? 'cancelled-inactive' : 'cancelled');
          return;
        }
        run.append({ ev: 'wait', detail: 'host-busy' });
        await p.sleep(10_000);
      }
    }],
    ['stop', stop],
    ['snapshot', async () => {
      if (!p.hasData()) {
        if (kind !== 'install') throw new OpError('aihub-store-missing');
        return;
      }
      const s = run.read();
      if (!s.snapshot) run.update({ snapshot: snapName });
      const name = s.snapshot ?? snapName;
      await hub(async () => {
        if (await p.snapshotReady(name)) return;
        run.read();
        await p.snapshot(from || to, name);
        if (!await p.snapshotReady(name)) throw new OpError('aihub-snapshot-incomplete');
      });
    }],
    ['select', async () => { if (p.current() !== to) await p.select(to); }],
    ['tailscale-login', async () => { await p.tailscaleLogin(detail => { run.read(); run.append({ ev: 'wait', detail }); }); }],
    ['migrate', async () => {
      if (kind === 'install' && !run.read().snapshot) {
        // Init is idempotent: a replay finds the same user and issues a fresh key for the default Cell.
        run.update({ touched: true });
        await hub(() => p.init(to));
        if (!p.hasData()) throw new OpError('aihub-init-incomplete');
        return;
      }
      // Replay a half-finished manual restore before inspecting the store it was swapping.
      if (kind === 'rollback' && rollbackSnapshot && run.read().touched) await hub(() => p.finishInterruptedRestore(to, rollbackSnapshot));
      const schema = await hub(() => p.schema(to));
      if (schema === 'current') return;
      // An install that took over a stuck operation restores the snapshot that operation took.
      const fallback = kind === 'rollback' ? rollbackSnapshot : kind === 'install' && initial.snapshot !== snapName ? initial.snapshot : undefined;
      if (schema === 'newer' && fallback) {
        run.update({ touched: true });
        await hub(() => p.restore(to, fallback, 'manual'));
        if (await hub(() => p.schema(to)) !== 'current') throw new OpError('aihub-restored-schema-invalid');
      } else if (schema === 'pending') {
        run.update({ touched: true });
        await hub(() => p.migrate(to));
        if (await hub(() => p.schema(to)) !== 'current') throw new OpError('aihub-migrate-incomplete');
      } else throw new OpError(schema === 'newer' ? 'aihub-schema-newer' : 'aihub-schema-pending');
    }],
    ['start', start],
    ['publish', async () => { if (kind === 'install') await p.publish(); }],
    ['verify', () => verify(to)],
    ['commit', async () => {
      const { snapshot } = run.read();
      if (from && from !== to && snapshot) await p.recordPrevious(from, to, snapshot);
      if (kind !== 'rollback') p.dropPrepared(to);
      await commit(to, initial.step === 'commit');
    }],
  ];
  try { await sequence(steps, initial.step ?? ''); }
  catch (error) {
    const s = run.read();
    const code = reason(error);
    run.append({ ev: 'fail', code });
    if (code === 'cancelled-inactive') return finish('rolled-back', 'cancelled');
    if (code === 'cancelled') {
      run.update({ phase: 'rolling-back', step: 'cancel' });
      return recovery(code);
    }
    if (s.step === 'preflight' && (kind !== 'install' || !initial.snapshot)) return finish('failed', code);
    if (kind === 'install' || s.step === 'commit') {
      // A failed install leaves nothing it started on: the services are stopped and disabled, and a rerun starts
      // from the install files — which enable them again — not from a verify that cannot pass while they are down.
      if (kind === 'install' && s.step !== 'commit') {
        await stop().catch(() => {});
        await p.disableUnits?.().catch(() => {});
        run.update({ step: 'host-files' });
      }
      run.update({ phase: 'stuck' });
      return finish('failed', code);
    }
    run.update({ phase: 'rolling-back', step: s.step === 'pause' ? 'cancel' : 'undo-stop' });
    return recovery(code);
  }
  return finish('committed');
}
