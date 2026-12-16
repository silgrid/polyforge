import { NativeClientError } from '../shared/native-remote.ts';
import type { NativeAdoptedOp, NativeRequestTarget, NativeRequestAction } from '../shared/native-remote.ts';
import type { HostOpState } from '@polyforge/host';
import { buildHostOpArgv } from './hostop-transport.ts';
import type { HostOpInspection, HostOpRequest, HostOpTransport } from './hostop-transport.ts';

/** 「强制继续」「取消」 are offered only while the operation waits in its pause step for the host to go idle. */
export function lifecycleRequestOffer(op: HostOpRequest | NativeAdoptedOp, inspection: HostOpInspection): NativeRequestTarget | undefined {
  if (inspection.status !== 'running') return;
  const { state, events } = inspection;
  if (state.requestsClosed || state.step !== (op.kind === 'uninstall' ? 'uninstall-pause' : op.kind.startsWith('aihub-') ? 'aihub-pause' : 'pause')) return;
  if (events.at(-1)?.ev !== 'wait') return;
  return { id: state.id, attempt: state.attempt };
}

/** The operation's own script writes the request into host-op.json; it answers whether the attempt still waits.
 * The entry may be the active operation another client started: its recorded command line names the versioned bundle
 * that must run the request. */
export async function sendLifecycleRequest(transport: HostOpTransport, op: HostOpRequest | NativeAdoptedOp | HostOpState,
  shown: NativeRequestTarget, action: NativeRequestAction): Promise<boolean> {
  if (shown.id !== op.id || (action !== 'force' && action !== 'cancel')) return false;
  const entry = 'cmd' in op ? op.cmd.slice(0, 2) : buildHostOpArgv(op).slice(0, 2);
  const reply = await transport.exec([...entry, 'request', '--op', op.id, '--attempt', String(shown.attempt), '--action', action], null);
  if (reply.code === 0) return true;
  if (reply.code === 1 && reply.stdout.includes('"stale"')) return false;
  throw new NativeClientError(`主机拒绝了请求（退出码 ${reply.code}）${reply.stderr.trim() ? `：${reply.stderr.trim().slice(-300)}` : ''}。`);
}
