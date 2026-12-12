import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { isRootFetchPlan, type RootFetchPlan } from './root-setup-staging.ts';

export type OrdinaryApproval = 'completed' | 'declined' | 'unknown';
export type NativeSetupRequest = Readonly<{
  target: Readonly<SshTarget>; hostKey: Readonly<SshHostKey>; setup: RootFetchPlan;
}>;

type Answer = { kind: 'password'; bytes: Buffer } | { kind: 'no-password' } | null;
export type PromptNativeSetup = (request: NativeSetupRequest) => Promise<Answer>;

// Main only: same verified login, non-PTY, trusted server dispatch and input audit policy; no dispatch after abort.
export type SetupChannel = (request: NativeSetupRequest, argv: readonly string[],
  output: (stream: 'stdout' | 'stderr', chunk: Uint8Array) => void, signal: AbortSignal) => Promise<{
    // Resolves after EOF is queued and the line buffer is no longer referenced by the writer.
    end(line: Buffer | null): Promise<void>;
    done: Promise<number | null>;
    close(): void;
  }>;

export class NativeSetupNotDispatched extends Error {}

const dispatched = new WeakSet<RootFetchPlan>();

/** No generic SSH exec fallback: the authorized composition must supply a trusted channel. */
export async function approveNativeRootSetup(request: NativeSetupRequest, live: () => boolean, prompt: PromptNativeSetup,
  open: SetupChannel, deadline = 360_000, scope?: AbortSignal): Promise<OrdinaryApproval> {
  const { setup } = request;
  if (!isRootFetchPlan(setup) || scope?.aborted || !live() || request.target.user !== setup.login.name || !request.hostKey.fingerprint) return 'declined';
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

  let channel: Awaited<ReturnType<SetupChannel>> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const stop = new AbortController();
  let count = 0;
  let clean = true;
  const receipt = Buffer.from(setup.receipt);
  try {
    if (dispatched.has(setup)) return 'unknown';
    if (scope?.aborted || !live()) return 'declined';
    dispatched.add(setup);
    const wait = async (): Promise<OrdinaryApproval> => {
      channel = await open(bound, line ? setup.passwordArgv : setup.nonInteractiveArgv, (stream, chunk) => {
        if (!clean || stop.signal.aborted || !chunk.length) return;
        if (stream !== 'stdout' || chunk.length > receipt.length - count) { clean = false; return; }
        for (const byte of chunk) if (byte !== receipt[count++]) { clean = false; return; }
      }, stop.signal).catch(error => {
        if (error instanceof NativeSetupNotDispatched) return undefined;
        throw error;
      });
      if (!channel) return 'declined';
      const done = channel.done.catch(() => null);
      if (stop.signal.aborted || !live()) { channel.close(); channel = undefined; return 'unknown'; }
      try { await channel.end(line); } finally { line?.fill(0); }
      const code = await done;
      return live() && code === 0 && clean && count === receipt.length ? 'completed' : 'unknown';
    };
    const late = new Promise<OrdinaryApproval>(resolve => {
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
