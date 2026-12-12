import { NativeClientError } from '../shared/native-remote.ts';
import type { NativeRequestTarget, NativeRequestAction } from '../shared/native-remote.ts';
import { buildHostOpArgv, isRootHostOpAccount, pollHostOp, requestHostOp, rootHostDir, rootInstall, verifyRelease } from './hostop-transport.ts';
import type { HostOpInspection, HostOpRequest, HostOpTransport } from './hostop-transport.ts';

// These flags identify the bundled parser without executing a command to test for support.
const flags = {
  request: 'kind === "request" ? ["--op", "--attempt", "--action"]',
};

async function supports(transport: HostOpTransport, script: string, kind: keyof typeof flags): Promise<boolean> {
  const r = await transport.exec(['grep', '-Fq', '--', flags[kind], script], null);
  return r.code === 0 && r.stdout === '' && r.stderr === '';
}

export async function lifecycleRequestOffer(transport: HostOpTransport, op: HostOpRequest, inspection: HostOpInspection,
  ordinaryReleases?: string): Promise<NativeRequestTarget | undefined> {
  if (inspection.status !== 'running') return;
  const { state, events } = inspection;
  if (state.phase !== 'running' || state.requestsClosed || state.request === 'cancel' ||
      state.step !== (op.kind === 'uninstall' ? 'uninstall-pause' : 'pause')) return;
  const last = events.at(-1);
  if (last?.ev !== 'wait' || last.detail !== 'host-busy' || last.step !== state.step || last.attempt !== state.attempt) return;
  const script = buildHostOpArgv(op)[1];
  const version = op.releaseDir.slice(op.releaseDir.lastIndexOf('/') + 1);
  const releases = ordinaryReleases ?? `${rootInstall}/releases`;
  const mode = ordinaryReleases ? 'linux-user' : 'linux-root';
  if (ordinaryReleases ? op.releaseDir !== `${releases}/${version}` || (op.kind !== 'upgrade' && op.kind !== 'rollback') :
    !op.releaseDir.startsWith(`${releases}/`) || !await isRootHostOpAccount(transport)) return;
  try {
    await verifyRelease(transport, mode, op.releaseDir, version, op.releaseSource);
    if (op.kind === 'rollback') await verifyRelease(transport, mode, `${releases}/${op.to}`, op.to, op.targetSource);
  } catch { return; }
  if (!await supports(transport, script, 'request')) return;
  return { id: state.id, attempt: state.attempt };
}

export async function sendLifecycleRequest(transport: HostOpTransport, hostDir: string, op: HostOpRequest,
  shown: NativeRequestTarget, action: NativeRequestAction, ordinaryReleases?: string): Promise<boolean> {
  if ((!ordinaryReleases && hostDir !== rootHostDir) || shown.id !== op.id || (action !== 'force' && action !== 'cancel')) return false;
  const offer = await lifecycleRequestOffer(transport, op, await pollHostOp(transport, hostDir, op), ordinaryReleases);
  if (!offer || offer.attempt !== shown.attempt) return false;
  const entry = buildHostOpArgv(op).slice(0, 2);
  return requestHostOp({ async request(_dir, id, attempt, request) {
    const reply = await transport.exec([...entry, 'request', '--op', id, '--attempt', String(attempt), '--action', request], null).catch(() => undefined);
    if (reply && !reply.stderr) {
      if (reply.code === 0 && reply.stdout === '{"status":"accepted"}\n') return true;
      if (reply.code === 1 && reply.stdout === '{"status":"stale"}\n') return false;
    }
    throw new NativeClientError('请求结果未知或主机拒绝执行；请重新查询进度。不会自动重发。');
  } }, hostDir, offer, action);
}
