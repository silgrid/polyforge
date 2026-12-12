import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { isRootFetchPlan, isRootUninstallPlan, type NativeApprovalPlan, type RootFetchPlan } from './root-setup-staging.ts';

export type OrdinaryApproval = 'completed' | 'declined' | 'unknown';
export type NativeSetupRequest<P extends NativeApprovalPlan = RootFetchPlan> = Readonly<{
  target: Readonly<SshTarget>; hostKey: Readonly<SshHostKey>; setup: P;
}>;

type Answer = { kind: 'password'; bytes: Buffer } | { kind: 'no-password' } | null;
export type PromptNativeSetup<P extends NativeApprovalPlan = RootFetchPlan> = (request: NativeSetupRequest<P>) => Promise<Answer>;

// Main only: same verified login, non-PTY, trusted server dispatch and input audit policy; no dispatch after abort.
export type SetupChannel<P extends NativeApprovalPlan = RootFetchPlan> = (request: NativeSetupRequest<P>, argv: readonly string[],
  output: (stream: 'stdout' | 'stderr', chunk: Uint8Array) => void, signal: AbortSignal) => Promise<{
    // Resolves after EOF is queued and the line buffer is no longer referenced by the writer.
    end(line: Buffer | null): Promise<void>;
    done: Promise<number | null>;
    close(): void;
  }>;

export class NativeSetupNotDispatched extends Error {}

const dispatched = new WeakSet<NativeApprovalPlan>();

/** No generic SSH exec fallback: the authorized composition must supply a trusted channel. */
export async function approveNativeRootSetup(request: NativeSetupRequest, live: () => boolean, prompt: PromptNativeSetup,
  open: SetupChannel, deadline = 360_000, scope?: AbortSignal): Promise<OrdinaryApproval> {
  if (!isRootFetchPlan(request.setup)) return 'declined';
  const result = await approveNativeSystem(request, live, prompt, open, deadline, scope);
  return typeof result === 'string' ? result : result.code === 0 && result.stdout === request.setup.receipt ? 'completed' : 'unknown';
}

export async function approveNativeSystem<P extends NativeApprovalPlan>(request: NativeSetupRequest<P>, live: () => boolean,
  prompt: PromptNativeSetup<P>, open: SetupChannel<P>, deadline: number, scope?: AbortSignal):
  Promise<'declined' | 'unknown' | { code: number; stdout: string }> {
  const { setup } = request;
  if ((!isRootFetchPlan(setup) && !isRootUninstallPlan(setup)) || scope?.aborted || !live() || request.target.user !== setup.login.name || !request.hostKey.fingerprint) return 'declined';
  if (dispatched.has(setup)) return 'unknown';
  const bound = Object.freeze({ setup, target: Object.freeze({ ...request.target }), hostKey: Object.freeze({ ...request.hostKey }) });
  let answer: Answer;
  try { answer = await prompt(bound); } catch { return 'declined'; }
  let line: Buffer | null = null;
  if (answer?.kind === 'password') {
    const bytes = answer.bytes;
    try {
      if (!bytes.length || bytes.length > 255 || bytes.some(byte => byte === 0 || byte === 10 || byte === 13)) return 'declined';
      line = Buffer.alloc(bytes.length + 1);
      bytes.copy(line);
      line[line.length - 1] = 10;
    } finally { bytes.fill(0); }
  } else if (answer?.kind !== 'no-password') return 'declined';

  let channel: Awaited<ReturnType<SetupChannel<P>>> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const stop = new AbortController();
  const output: Buffer[] = [];
  let count = 0;
  let clean = true;
  const limit = isRootFetchPlan(setup) ? Buffer.byteLength(setup.receipt) : 128;
  try {
    if (dispatched.has(setup)) return 'unknown';
    if (scope?.aborted || !live()) return 'declined';
    dispatched.add(setup);
    const wait = async () => {
      channel = await open(bound, line ? setup.passwordArgv : setup.nonInteractiveArgv, (stream, chunk) => {
        if (!clean || stop.signal.aborted || !chunk.length) return;
        if (stream !== 'stdout' || chunk.length > limit - count) { clean = false; return; }
        count += chunk.length;
        output.push(Buffer.from(chunk));
      }, stop.signal).catch(error => {
        if (error instanceof NativeSetupNotDispatched) return undefined;
        throw error;
      });
      if (!channel) return 'declined' as const;
      const done = channel.done.catch(() => null);
      if (stop.signal.aborted || !live()) { channel.close(); channel = undefined; return 'unknown' as const; }
      try { await channel.end(line); } finally { line?.fill(0); }
      const code = await done;
      const stdout = clean ? Buffer.concat(output).toString('utf8') : '';
      if (!live() || code === null) return 'unknown' as const;
      if (isRootFetchPlan(setup)) return { code, stdout };
      // Only the helper's optional Serve outcomes cross into the ordinary process.
      const ports = '(removed|absent|preserved|off-failed|unverified|not-configured)';
      const known = new RegExp(`^polyforge-root-uninstall-completed:${setup.passwordArgv.at(-1)}:443=${ports},8443=${ports}\\n(?![\\s\\S])`);
      return { code, stdout: code === 0 && known.test(stdout) ? stdout : '' };
    };
    const late = new Promise<'unknown'>(resolve => {
      abort = () => { stop.abort(); resolve('unknown'); };
      scope?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(abort, deadline);
    });
    return await Promise.race([wait(), late]);
  } catch { return 'unknown'; }
  finally {
    stop.abort();
    clearTimeout(timer);
    if (abort) scope?.removeEventListener('abort', abort);
    try { channel?.close(); } catch { /* No remote diagnostic leaves the approval channel. */ }
    line?.fill(0);
  }
}
