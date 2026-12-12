import { OpError } from './operations.ts';
import { claimHostOp, readHostOp, type HostOpRun, type HostOpState, type HostOpTerminalEvent } from './state.ts';
import { versionName } from './linux.ts';

export type OrdinaryUninstallIntent = Readonly<{
  id: string; from: string; source: Readonly<NonNullable<HostOpState['source']>>; cmd: readonly string[]; client: string; resume?: boolean;
}>;
export interface OrdinaryUninstallPlatform {
  readonly hostDir: string;
  preflight(intent: OrdinaryUninstallIntent, mayHaveHold: boolean): Promise<void>;
  pause(): Promise<boolean>;
  resume(): Promise<void>;
  sleep(ms: number): Promise<void>;
  hold(enabled: boolean): Promise<void>;
  cleanupKeepData(): Promise<void>;
}

export type SystemResult = { status: 'not-dispatched' | 'partial' | 'failed' | 'unknown' } |
  { status: 'reply'; code: number; stdout: string; stderr: string };
export interface OrdinaryUninstallSystem {
  // Only trusted composition may supply replies, bound to the approved peer, account and fixed command.
  apply(token: string, signal: AbortSignal): Promise<SystemResult>;
}

const serveCodes = ['removed', 'absent', 'preserved', 'off-failed', 'unverified', 'not-configured'] as const;
type ServeCode = typeof serveCodes[number];
type Serve = Record<443 | 8443, ServeCode>;
type Status = 'busy' | 'blocked' | 'cancelled' | 'not-dispatched' | 'failed' | 'partial' | 'unknown' | 'cleanup-pending';
export type OrdinaryUninstallResult = { status: Status } | { status: 'committed'; serve?: Serve } |
  { status: 'finished'; terminal: HostOpTerminalEvent };

function readServeResults(token: string, reply: SystemResult): Serve | undefined {
  if (reply?.status !== 'reply' || reply.code !== 0 || reply.stderr !== '' || typeof reply.stdout !== 'string' || reply.stdout.length > 128) return;
  const m = /^polyforge-root-uninstall-completed:([a-f0-9]{32}):443=([a-z-]+),8443=([a-z-]+)\n$/.exec(reply.stdout);
  const first = serveCodes.find(code => code === m?.[2]), second = serveCodes.find(code => code === m?.[3]);
  if (m?.[0] === reply.stdout && m[1] === token && first && second) return { 443: first, 8443: second };
}

async function bounded(call: (signal: AbortSignal) => Promise<SystemResult>): Promise<SystemResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<SystemResult>(resolve => {
    timer = setTimeout(() => { resolve({ status: 'unknown' }); controller.abort(); }, 5 * 60_000);
  });
  try { return (await Promise.race([call(controller.signal), timeout])) ?? { status: 'unknown' }; }
  catch { return { status: 'unknown' }; }
  finally { clearTimeout(timer!); }
}

const steps = ['claim', 'ordinary-preflight', 'ordinary-drain', 'ordinary-cancel', 'ordinary-hold', 'ordinary-system', 'ordinary-cleanup', 'ordinary-no-dispatch'] as const;

function matches(state: HostOpState | null, intent: OrdinaryUninstallIntent) {
  return !!state && state.id === intent.id && state.kind === 'uninstall' && state.phase === 'running' && state.from === intent.from && state.to === undefined &&
    state.client === intent.client && state.source?.type === intent.source.type && state.source.sha256 === intent.source.sha256 &&
    JSON.stringify(state.cmd) === JSON.stringify(intent.cmd) && steps.some(step => state.step === step);
}

export async function runOrdinaryUninstall(intent: OrdinaryUninstallIntent, platform: OrdinaryUninstallPlatform,
  system: OrdinaryUninstallSystem, disconnected?: AbortSignal): Promise<OrdinaryUninstallResult> {
  if (!/^[a-f0-9]{32}$/.test(intent.id) || !versionName(intent.from) || !/^[a-f0-9]{64}$/.test(intent.source.sha256) ||
      (intent.source.type !== 'channel' && intent.source.type !== 'dev')) throw new OpError('hostop-invalid-operation');
  if (intent.resume) {
    const active = readHostOp(platform.hostDir);
    if (active && !matches(active, intent)) return { status: 'blocked' };
  }
  const { id, from, source, client, cmd } = intent;
  const claim = claimHostOp(platform.hostDir, intent.resume ? { id, resume: true } : { id, from, source, client, cmd: [...cmd], kind: 'uninstall' });
  if (claim.status === 'finished') return { status: 'finished', terminal: claim.terminal };
  if (!('run' in claim)) return { status: claim.status };
  const current = claim.run.read();
  if (!matches(current, intent)) throw new OpError('hostop-invalid-operation');
  return runSteps(claim.run, platform, system, { id, from, source: { ...source }, client, cmd: [...cmd], resume: intent.resume }, disconnected);
}

async function runSteps(run: HostOpRun, p: OrdinaryUninstallPlatform, system: OrdinaryUninstallSystem,
  intent: OrdinaryUninstallIntent, disconnected?: AbortSignal): Promise<OrdinaryUninstallResult> {
  const token = intent.id;
  let cursor = run.read().step;
  const step = (name: typeof steps[number]) => {
    run.update({ step: name });
    cursor = name;
    run.append({ ev: 'start' });
  };
  const cancel = async (noDispatch: boolean) => {
    if (noDispatch) { run.read(); await p.hold(false); }
    run.read();
    await p.resume();
    run.finish({ ev: 'rolled-back', code: noDispatch ? 'system-not-dispatched' : 'cancelled' });
    return { status: noDispatch ? 'not-dispatched' : 'cancelled' } as const;
  };

  try {
    if (cursor === 'claim' || cursor === 'ordinary-preflight') {
      step('ordinary-preflight');
      await p.preflight(intent, false);
      step('ordinary-drain');
    }
    if (cursor === 'ordinary-drain') {
      if (intent.resume && !run.read().requestsClosed) await p.preflight(intent, false);
      while (!run.read().requestsClosed) {
        if (disconnected?.aborted) return { status: 'unknown' };
        const idle = await p.pause();
        const { request } = run.read();
        if (request || idle) {
          if (run.closeRequests(request)) break;
        } else {
          run.append({ ev: 'wait', detail: 'host-busy' });
          await p.sleep(10_000);
        }
      }
      step(run.read().request === 'cancel' ? 'ordinary-cancel' : 'ordinary-hold');
    }
    if (cursor === 'ordinary-cancel' || cursor === 'ordinary-no-dispatch') return await cancel(cursor === 'ordinary-no-dispatch');

    if (!run.read().requestsClosed) throw new OpError('hostop-uninstall-request-window-open');
    let serve: Serve | undefined;
    if (cursor !== 'ordinary-cleanup') {
      const firstDispatch = cursor === 'ordinary-hold';
      if (firstDispatch) await p.preflight(intent, true);
      run.read();
      await p.hold(true);
      if (firstDispatch) step('ordinary-system');
      run.read();
      const result = await bounded(signal => system.apply(token, signal));
      run.read();
      if (firstDispatch && result.status === 'not-dispatched') {
        step('ordinary-no-dispatch');
        return await cancel(true);
      }
      if (result.status !== 'reply' || result.code !== 0) {
        const status = result.status === 'reply' || result.status === 'failed' ? 'failed' : result.status === 'partial' ? 'partial' : 'unknown';
        run.append({ ev: 'wait', code: `system-${status}` });
        return { status };
      }
      // Output annotates the operation; authorization is the approved invocation's successful exit.
      serve = readServeResults(token, result);
      if (serve) for (const port of [443, 8443] as const) run.append({ ev: 'done', code: `serve-${port}-${serve[port]}` });
      step('ordinary-cleanup');
    }
    run.read();
    await p.cleanupKeepData();
    run.finish({ ev: 'committed' });
    return { status: 'committed', ...(serve && { serve }) };
  } catch {
    const state = run.read();
    if (state.step === 'ordinary-preflight') {
      run.finish({ ev: 'failed', code: 'ordinary-uninstall-preflight' });
      return { status: 'failed' };
    }
    // A failed terminal on a stuck operation would allow a new install to take it over.
    const status = state.step === 'ordinary-cleanup' ? 'cleanup-pending' : 'failed';
    run.append({ ev: 'wait', code: status === 'failed' ? 'ordinary-uninstall-failed' : status });
    return { status };
  }
}
