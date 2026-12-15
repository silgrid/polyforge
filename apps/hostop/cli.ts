import { OpError } from './operations.ts';
import { snapshotName, versionName } from './linux.ts';

export type CliArgs = { kind: 'root-setup'; account: string; remote: boolean } |
  { kind: 'request'; id: string; attempt: number; action: 'force' | 'cancel' } |
  { kind: 'uninstall'; id: string; from: string; client: string; resume: boolean; deleteData: boolean } |
  { kind: AihubKind; id: string; client: string; resume: boolean; snapshot?: string } | {
  kind: 'install' | 'upgrade' | 'rollback'; id: string; to: string; client: string;
  remote: boolean; resume: boolean; port?: number; aihubPort?: number; hostname?: string; authKey?: string; rollbackSnapshot?: string;
};

export type AihubKind = 'aihub-restore' | 'aihub-delete' | 'aihub-clear';
const aihubKinds: readonly string[] = ['aihub-restore', 'aihub-delete', 'aihub-clear'] satisfies AihubKind[];
export const isAihubOp = (args: CliArgs): args is Extract<CliArgs, { kind: AihubKind }> => aihubKinds.includes(args.kind);

export function parseCli(argv: string[]): CliArgs {
  const invalid = (): never => { throw new OpError('hostop-invalid-arguments'); };
  const [kind, ...rest] = argv;
  const allow = kind === 'root-setup' ? ['--account', '--remote'] : kind === 'install' ? ['--op', '--to', '--client', '--resume', '--port', '--aihub-port', '--hostname', '--auth-key', '--remote'] :
    kind === 'upgrade' ? ['--op', '--to', '--client', '--resume'] : kind === 'rollback' ? ['--op', '--to', '--client', '--resume', '--snapshot'] :
    kind === 'request' ? ['--op', '--attempt', '--action'] :
    kind === 'uninstall' ? ['--op', '--from', '--client', '--resume', '--delete-data'] :
    kind === 'aihub-restore' ? ['--op', '--client', '--resume', '--snapshot'] : aihubKinds.includes(kind) ? ['--op', '--client', '--resume'] : invalid();
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (!allow.includes(k) || flags.has(k)) invalid();
    if (k === '--remote' || k === '--resume' || k === '--delete-data') { flags.set(k, ''); continue; }
    const v = rest[++i];
    if (!v || v.startsWith('--')) return invalid();
    flags.set(k, v);
  }
  const remote = flags.has('--remote');
  if (kind === 'root-setup') {
    const account = flags.get('--account');
    if (!account || account === 'root' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(account)) return invalid();
    return { kind, account, remote };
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
  if (kind === 'aihub-restore' || kind === 'aihub-delete' || kind === 'aihub-clear') {
    const snapshot = flags.get('--snapshot');
    if (kind === 'aihub-restore' && (!snapshot || !snapshotName(snapshot))) return invalid();
    return { kind, id, client, resume: flags.has('--resume'), ...(snapshot ? { snapshot } : {}) };
  }
  if (kind !== 'install' && kind !== 'upgrade' && kind !== 'rollback') return invalid();
  const to = flags.get('--to'), rawPort = flags.get('--port'), rawAihubPort = flags.get('--aihub-port');
  const hostname = flags.get('--hostname'), authKey = flags.get('--auth-key');
  const rollbackSnapshot = flags.get('--snapshot');
  // The page, preview (page + 1) and AIHub listeners must not share a port; no port number is reserved.
  const port = rawPort ? Number(rawPort) : undefined, aihubPort = rawAihubPort ? Number(rawAihubPort) : undefined;
  // The node name is a DNS label; the auth key arrives as a file path, never the key itself.
  if (!to || !versionName(to) ||
      (rawPort && (!/^\d{4,5}$/.test(rawPort) || port! < 1024 || port! > 65534)) ||
      (rawAihubPort && (!/^\d{4,5}$/.test(rawAihubPort) || aihubPort! < 1024 || aihubPort! > 65534)) ||
      (port !== undefined && aihubPort !== undefined && (aihubPort === port || aihubPort === port + 1)) ||
      (kind === 'rollback' && (!rollbackSnapshot || !snapshotName(rollbackSnapshot))) ||
      (kind === 'install' && ((hostname !== undefined && !/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname)) ||
        (authKey !== undefined && !/^file:\/[A-Za-z0-9_./-]+$/.test(authKey))))) return invalid();
  return { kind, id, to, client, remote, resume: flags.has('--resume'), ...(port !== undefined ? { port } : {}),
    ...(aihubPort !== undefined ? { aihubPort } : {}), ...(hostname !== undefined ? { hostname } : {}),
    ...(authKey !== undefined ? { authKey } : {}), ...(rollbackSnapshot ? { rollbackSnapshot } : {}) };
}
