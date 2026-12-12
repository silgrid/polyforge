import { createHash } from 'node:crypto';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { NativeClientError } from '../shared/native-remote.ts';
import type { HostOpTransport } from './hostop-transport.ts';

export function nativeIntentKey(target: SshTarget, key: SshHostKey): string {
  return createHash('sha256').update(JSON.stringify([target.host, target.port, target.user, key.fingerprint])).digest('hex');
}

export const uninstallProgram = ['/var/lib/polyforge/host-admin/uninstall', 'apply'] as const;

// Root runs only bytes it copied into its own directory and checked against the digest; the account cannot swap them.
const rootSetup = `set -eu
umask 022
d=/var/lib/polyforge/root-setup
rm -rf -- "$d"
install -d -m 700 -- "$d"
cp -- "$1" "$d/a.tar"
printf '%s  %s\\n' "$2" "$d/a.tar" | sha256sum -c --status -
tar --no-same-owner -xf "$d/a.tar" -C "$d" runtime/bin/node hostop/hostop.mjs
exec "$d/runtime/bin/node" "$d/hostop/hostop.mjs" root-setup --account "$3" --remote`;

export function rootSetupArgv(archive: string, sha256: string, account: string): string[] {
  return ['/bin/sh', '-c', rootSetup, 'polyforge-root-setup', archive, sha256, account];
}

const wrongPassword = /incorrect password|Sorry, try again|no password was provided/;

/** The password goes only to sudo's stdin; it is never stored, logged or put in argv. */
export async function runSudo(transport: HostOpTransport, argv: readonly string[], password?: string): Promise<void> {
  const sudo = ['/usr/bin/env', 'LC_ALL=C', '/usr/bin/sudo'];
  const free = await transport.exec([...sudo, '-n', 'true'], null);
  let result;
  if (free.code === 0) result = await transport.exec([...sudo, '-n', '--', ...argv], null, 300_000);
  else if (!password) throw new NativeClientError('需要 sudo 密码：请输入后重试。');
  else {
    result = await transport.exec([...sudo, '-k', '-S', '-p', '', '--', ...argv], `${password}\n`, 300_000);
    if (result.code === 1 && wrongPassword.test(result.stderr)) throw new NativeClientError('sudo 密码错误，请重新输入。');
  }
  if (result.code !== 0) {
    const reason = result.stderr.trim().split('\n').slice(-3).join(' ').slice(-300);
    throw new NativeClientError(`sudo 执行失败（退出码 ${result.code}）${reason ? `：${reason}` : ''}。可以重试。`);
  }
}
