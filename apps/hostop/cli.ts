import { OpError } from './operations.ts';
import { addressShape, snapshotName, versionName } from './linux.ts';

export type CliArgs = { kind: 'supervise'; state: string } |
  { kind: 'status' } | { kind: 'start-host' } |
  { kind: 'request'; id: string; attempt: number; action: 'force' | 'cancel' } |
  { kind: 'uninstall'; id: string; from: string; client: string; resume: boolean; deleteData: boolean } |
  { kind: AihubKind; id: string; client: string; resume: boolean; snapshot?: string } |
  { kind: 'readdress'; id: string; client: string; address: string; rotateCert: boolean; resume: boolean } | {
  kind: 'install' | 'upgrade' | 'rollback'; id: string; to: string; client: string;
  resume: boolean; port?: number; aihubPort?: number; address?: string; rollbackSnapshot?: string;
};

export type AihubKind = 'aihub-restore' | 'aihub-delete' | 'aihub-clear';
const aihubKinds: readonly string[] = ['aihub-restore', 'aihub-delete', 'aihub-clear'] satisfies AihubKind[];
export const isAihubOp = (args: CliArgs): args is Extract<CliArgs, { kind: AihubKind }> => aihubKinds.includes(args.kind);

export function parseCli(argv: string[]): CliArgs {
  const invalid = (): never => { throw new OpError('hostop-invalid-arguments'); };
  const [kind, ...rest] = argv;
  const allow = kind === 'supervise' ? ['--state'] : kind === 'status' || kind === 'start-host' ? [] :
    kind === 'install' ? ['--op', '--to', '--client', '--resume', '--port', '--aihub-port', '--address'] :
    kind === 'upgrade' ? ['--op', '--to', '--client', '--resume'] : kind === 'rollback' ? ['--op', '--to', '--client', '--resume', '--snapshot'] :
    kind === 'request' ? ['--op', '--attempt', '--action'] :
    kind === 'uninstall' ? ['--op', '--from', '--client', '--resume', '--delete-data'] :
    kind === 'readdress' ? ['--op', '--client', '--resume', '--address', '--rotate-cert'] :
    kind === 'aihub-restore' ? ['--op', '--client', '--resume', '--snapshot'] : aihubKinds.includes(kind) ? ['--op', '--client', '--resume'] : invalid();
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (!allow.includes(k) || flags.has(k)) invalid();
    if (k === '--resume' || k === '--delete-data' || k === '--rotate-cert') { flags.set(k, ''); continue; }
    const v = rest[++i];
    if (!v || v.startsWith('--')) return invalid();
    flags.set(k, v);
  }
  if (kind === 'status' || kind === 'start-host') return { kind };
  if (kind === 'supervise') {
    const state = flags.get('--state');
    if (!state || !state.startsWith('/')) return invalid();
    return { kind, state };
  }
  const id = flags.get('--op');
  if (!id || !/^[A-Za-z0-9_-]{1,96}$/.test(id)) return invalid();
  if (kind === 'request') {
    const raw = flags.get('--attempt'), action = flags.get('--action');
    const attempt = Number(raw);
    if (!raw || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(attempt) || (action !== 'force' && action !== 'cancel')) return invalid();
    return { kind, id, attempt, action };
  }
  const client = flags.get('--client');
  if (!client || client.length > 100 || /[\x00-\x1f\x7f]/.test(client)) return invalid();
  if (kind === 'uninstall') {
    const from = flags.get('--from');
    if (!from || !versionName(from)) return invalid();
    return { kind, id, from, client, resume: flags.has('--resume'), deleteData: flags.has('--delete-data') };
  }
  if (kind === 'readdress') {
    const address = flags.get('--address');
    // The address names the origins the apply step rewrites; the shape is the same one the desktop validates.
    if (!address || !addressShape.test(address)) return invalid();
    return { kind, id, client, address, rotateCert: flags.has('--rotate-cert'), resume: flags.has('--resume') };
  }
  if (kind === 'aihub-restore' || kind === 'aihub-delete' || kind === 'aihub-clear') {
    const snapshot = flags.get('--snapshot');
    if (kind === 'aihub-restore' && (!snapshot || !snapshotName(snapshot))) return invalid();
    return { kind, id, client, resume: flags.has('--resume'), ...(snapshot ? { snapshot } : {}) };
  }
  if (kind !== 'install' && kind !== 'upgrade' && kind !== 'rollback') return invalid();
  const to = flags.get('--to'), rawPort = flags.get('--port'), rawAihubPort = flags.get('--aihub-port');
  const address = flags.get('--address'), rollbackSnapshot = flags.get('--snapshot');
  // The page, preview (page + 1) and AIHub listeners must not share a port; no port number is reserved.
  const port = rawPort ? Number(rawPort) : undefined, aihubPort = rawAihubPort ? Number(rawAihubPort) : undefined;
  if (!to || !versionName(to) ||
      (rawPort && (!/^\d{4,5}$/.test(rawPort) || port! < 1024 || port! > 65534)) ||
      (rawAihubPort && (!/^\d{4,5}$/.test(rawAihubPort) || aihubPort! < 1024 || aihubPort! > 65534)) ||
      (port !== undefined && aihubPort !== undefined && (aihubPort === port || aihubPort === port + 1)) ||
      (address !== undefined && !addressShape.test(address)) ||
      (kind === 'rollback' && (!rollbackSnapshot || !snapshotName(rollbackSnapshot)))) return invalid();
  return { kind, id, to, client, resume: flags.has('--resume'), ...(port !== undefined ? { port } : {}),
    ...(aihubPort !== undefined ? { aihubPort } : {}), ...(address !== undefined ? { address } : {}),
    ...(rollbackSnapshot ? { rollbackSnapshot } : {}) };
}
