import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, type Stats } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { accountPaths, installed, linuxPlatform, lookupAccount, node, pfWrapper, renderRootSetup, sync, units, versionName, type Account } from './linux.ts';
import { OpError } from './operations.ts';
import type { OrdinaryUninstallIntent, OrdinaryUninstallPlatform } from './ordinary-uninstall.ts';

function owned(path: string, uid: number, directory: boolean) {
  const st = node(path);
  if (!st || st.uid !== uid || (st.mode & 0o022) || !(directory ? st.isDirectory() : st.isFile())) throw new OpError('hostop-uninstall-installation-invalid');
  return st;
}

function ownedTree(home: string, path: string, uid: number, allowAbsent = false) {
  owned(home, uid, true);
  if (realpathSync(home) !== home) throw new OpError('hostop-home-invalid');
  for (const part of relative(home, path).split(sep)) {
    home = join(home, part);
    if (allowAbsent && !node(home)) return false;
    owned(home, uid, true);
  }
  return true;
}

function ownedJson(path: string, uid: number) {
  owned(path, uid, false);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function validHold(st: Stats, uid: number) {
  if (st.uid !== uid || (st.mode & 0o7777) !== 0o600 || !st.isFile() || st.nlink !== 1 || st.size !== 0)
    throw new OpError('hostop-hold-invalid');
}

export function checkOrdinaryUninstallInstall(account: Account, intent: OrdinaryUninstallIntent, mayHaveHold = false) {
  const { uid, home } = account;
  if (uid <= 0 || !versionName(intent.from)) throw new OpError('hostop-uninstall-account-invalid');
  const { install, state, entry } = accountPaths(account);
  const hostDir = join(state, 'host'), bundle = join(install, 'releases', intent.from), current = join(install, 'current');
  ownedTree(home, hostDir, uid);
  ownedTree(home, bundle, uid);
  ownedTree(home, join(home, '.local/bin'), uid);
  const selected = node(current);
  if (!selected?.isSymbolicLink() || selected.uid !== uid || readlinkSync(current) !== `releases/${intent.from}`)
    throw new OpError('hostop-current-mismatch');
  const manifest = ownedJson(join(bundle, '.release.json'), uid);
  if (manifest?.version !== intent.from || manifest?.source?.type !== intent.source.type || manifest?.source?.sha256 !== intent.source.sha256)
    throw new OpError('hostop-release-provenance-invalid');
  owned(join(bundle, 'bin'), uid, true);
  if (!(owned(join(bundle, 'bin/pf'), uid, false).mode & 0o111)) throw new OpError('hostop-uninstall-installation-invalid');
  if (!((owned(entry, uid, false).mode & 0o111) && readFileSync(entry, 'utf8') === pfWrapper(install)))
    throw new OpError('hostop-uninstall-entry-invalid');
  const config = ownedJson(join(hostDir, 'host.json'), uid);
  if (config?.port !== 30141) throw new OpError('hostop-uninstall-port-unsupported');
  const remote = /^https:\/\/[A-Za-z0-9.-]+\.ts\.net$/;
  if (!((config.origin === 'http://127.0.0.1:30141' && config.preview === 'http://127.0.0.1:30142') ||
        (typeof config.origin === 'string' && remote.test(config.origin) && config.preview === `${config.origin}:8443`)))
    throw new OpError('hostop-uninstall-config-invalid');
  const hold = node(join(hostDir, 'hold'));
  if (hold) {
    if (!mayHaveHold) throw new OpError('hostop-uninstall-hold-present');
    validHold(hold, uid);
  }
}

// The transaction has verified the installation before system teardown; a partial deletion need not still have its manifest.
export function cleanupOrdinaryInstall(account: Account) {
  const { uid, home } = account;
  if (process.platform !== 'linux' || uid <= 0 || process.getuid?.() !== uid || process.geteuid?.() !== uid)
    throw new OpError('hostop-uninstall-use-install-account');
  const { install, entry } = accountPaths(account);
  const hasInstall = ownedTree(home, install, uid, true);
  const hasEntry = ownedTree(home, dirname(entry), uid, true) && !!node(entry);
  if (!hasInstall && !hasEntry) return;
  for (const line of readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n')) {
    const mount = line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (!mount || mount === entry || mount === install || mount.startsWith(`${install}/`) ||
        (mount.startsWith(`${home}/`) && [install, entry].some(path => path.startsWith(`${mount}/`))))
      throw new OpError('hostop-uninstall-installation-mounted');
  }
  if (hasEntry && (!(owned(entry, uid, false).mode & 0o111) || readFileSync(entry, 'utf8') !== pfWrapper(install)))
    throw new OpError('hostop-uninstall-entry-invalid');
  if (hasEntry) { rmSync(entry, { force: true }); sync(dirname(entry)); }
  if (hasInstall) { rmSync(install, { recursive: true, force: true }); sync(dirname(install)); }
}

export async function linuxOrdinaryUninstallPlatform(): Promise<OrdinaryUninstallPlatform> {
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || !uid || process.geteuid?.() !== uid) throw new OpError('hostop-uninstall-use-install-account');
  const account = await lookupAccount(String(uid));
  const { state } = accountPaths(account);
  const hostDir = join(state, 'host');
  ownedTree(account.home, hostDir, uid);
  const native = linuxPlatform(account, { kind: 'uninstall', id: 'ordinary-uninstall', remote: false });
  return {
    hostDir, pause: native.pause, resume: native.resume, sleep: native.sleep,
    async cleanupKeepData() {
      const current = await lookupAccount(String(uid));
      if (current.name !== account.name || current.uid !== uid || current.home !== account.home)
        throw new OpError('hostop-uninstall-use-install-account');
      cleanupOrdinaryInstall(current);
    },
    async preflight(intent, mayHaveHold) {
      checkOrdinaryUninstallInstall(account, intent, mayHaveHold);
      const spec = renderRootSetup(account);
      if (!installed(`/etc/systemd/system/${units[0]}`, spec.hub, 0o644) ||
          !installed(`/etc/systemd/system/${units[1]}`, spec.station, 0o644)) throw new OpError('hostop-uninstall-unit-missing');
    },
    async hold(enabled) {
      ownedTree(account.home, hostDir, uid);
      const path = join(hostDir, 'hold');
      if (enabled) {
        const fd = openSync(path, constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try {
          validHold(fstatSync(fd), uid);
          fsyncSync(fd);
        } finally { closeSync(fd); }
      } else {
        const hold = node(path);
        if (hold) { validHold(hold, uid); unlinkSync(path); }
      }
      sync(hostDir);
    },
  };
}
