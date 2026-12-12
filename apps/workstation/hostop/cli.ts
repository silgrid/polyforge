import { OpError } from './operations.ts';
import { snapshotName, versionName } from './linux.ts';

export type CliArgs = { kind: 'root-setup'; account: string; remote: boolean } |
  { kind: 'request'; id: string; attempt: number; action: 'force' | 'cancel' } |
  { kind: 'uninstall'; id: string; from: string; client: string; resume: boolean } | {
  kind: 'install' | 'upgrade' | 'rollback'; id: string; to: string; client: string;
  remote: boolean; resume: boolean; port?: number; rollbackSnapshot?: string;
};

export function parseCli(argv: string[]): CliArgs {
  const invalid = (): never => { throw new OpError('hostop-invalid-arguments'); };
  const [kind, ...rest] = argv;
  const allow = kind === 'root-setup' ? ['--account', '--remote'] : kind === 'install' ? ['--op', '--to', '--client', '--resume', '--port', '--remote'] :
    kind === 'upgrade' ? ['--op', '--to', '--client', '--resume'] : kind === 'rollback' ? ['--op', '--to', '--client', '--resume', '--snapshot'] :
    kind === 'request' ? ['--op', '--attempt', '--action'] :
    kind === 'uninstall' ? ['--op', '--from', '--client', '--resume'] : invalid();
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (!allow.includes(k) || flags.has(k)) invalid();
    if (k === '--remote' || k === '--resume') { flags.set(k, ''); continue; }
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
    return { kind, id, from, client, resume: flags.has('--resume') };
  }
  if (kind !== 'install' && kind !== 'upgrade' && kind !== 'rollback') return invalid();
  const to = flags.get('--to'), rawPort = flags.get('--port');
  const rollbackSnapshot = flags.get('--snapshot');
  if (!to || !versionName(to) ||
      (rawPort && (!/^\d{4,5}$/.test(rawPort) || Number(rawPort) < 1024 || Number(rawPort) > 65534 || [8419,8420].includes(Number(rawPort)))) ||
      (kind === 'rollback' && (!rollbackSnapshot || !snapshotName(rollbackSnapshot)))) return invalid();
  return { kind, id, to, client, remote, resume: flags.has('--resume'), ...(rawPort ? { port: Number(rawPort) } : {}), ...(rollbackSnapshot ? { rollbackSnapshot } : {}) };
}
