import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, unlinkSync, type Stats } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { accountPaths, command, installed, linuxPlatform, lookupAccount, node, pfWrapper, renderRootSetup, sync, units, versionName, type Account } from './linux.ts';
import { OpError } from './operations.ts';
import type { OrdinaryUninstallIntent, OrdinaryUninstallPlatform } from './ordinary-uninstall.ts';
import type { HostOpRun } from './state.ts';

function owned(path: string, uid: number, directory: boolean) {
  const st = node(path);
  if (!st || st.uid !== uid || (st.mode & 0o022) || !(directory ? st.isDirectory() : st.isFile())) throw new OpError('hostop-uninstall-installation-invalid');
  return st;
}

function ownedTree(home: string, path: string, uid: number) {
  owned(home, uid, true);
  if (realpathSync(home) !== home) throw new OpError('hostop-home-invalid');
  for (const part of relative(home, path).split(sep)) {
    home = join(home, part);
    owned(home, uid, true);
  }
}

function ownedJson(path: string, uid: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o022) || st.nlink !== 1 || st.size > 8192)
      throw new OpError('hostop-uninstall-installation-invalid');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

function validHold(st: Stats, uid: number) {
  if (st.uid !== uid || (st.mode & 0o7777) !== 0o600 || !st.isFile() || st.nlink !== 1 || st.size !== 0)
    throw new OpError('hostop-hold-invalid');
}

function checkBundle(account: Account, intent: OrdinaryUninstallIntent, install: string) {
  const { uid, home } = account;
  const bundle = join(install, 'releases', intent.from), current = join(install, 'current');
  ownedTree(home, bundle, uid);
  const selected = node(current);
  if (!selected?.isSymbolicLink() || selected.uid !== uid || readlinkSync(current) !== `releases/${intent.from}`)
    throw new OpError('hostop-current-mismatch');
  const manifest = ownedJson(join(bundle, '.release.json'), uid);
  if (manifest?.version !== intent.from || manifest?.source?.type !== intent.source.type || manifest?.source?.sha256 !== intent.source.sha256)
    throw new OpError('hostop-release-provenance-invalid');
  owned(join(bundle, 'bin'), uid, true);
  if (!(owned(join(bundle, 'bin/pf'), uid, false).mode & 0o111)) throw new OpError('hostop-uninstall-installation-invalid');
  return bundle;
}

function checkEntry(path: string, install: string, uid: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true }), wrapper = pfWrapper(install);
    if (!st.isFile() || st.uid !== BigInt(uid) || (st.mode & 0o022n) || !(st.mode & 0o111n) ||
        st.nlink !== 1n || st.size !== BigInt(Buffer.byteLength(wrapper)) || readFileSync(fd, 'utf8') !== wrapper)
      throw new OpError('hostop-uninstall-entry-invalid');
    return `${st.dev}:${st.ino}`;
  } finally { closeSync(fd); }
}

export function checkOrdinaryUninstallInstall(account: Account, intent: OrdinaryUninstallIntent, mayHaveHold = false) {
  const { uid, home } = account;
  if (uid <= 0 || !versionName(intent.from)) throw new OpError('hostop-uninstall-account-invalid');
  const { state } = accountPaths(account);
  const hostDir = join(state, 'host');
  ownedTree(home, hostDir, uid);
  const retirement = inspectRetirement(account, intent);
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
  return retirement;
}

type Retirement = NonNullable<ReturnType<HostOpRun['read']>['ordinaryRetirement']>;
const archivePath = (install: string) => `${install}.uninstalled`;
const mountInfo = () => readFileSync('/proc/self/mountinfo', 'utf8');

function refuseMounts(home: string, paths: readonly string[], info: string) {
  for (const row of info.trim().split('\n')) {
    const field = row.split(' ')[4];
    if (!field?.startsWith('/')) throw new OpError('hostop-uninstall-mountinfo-invalid');
    const path = field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (paths.some(at => path === at || path.startsWith(`${at}/`) ||
        (path.startsWith(`${home}/`) && at.startsWith(`${path}/`)))) throw new OpError('hostop-uninstall-installation-mounted');
  }
}

function identity(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return `${dev}:${ino}`;
}

function inspectTree(account: Account, intent: OrdinaryUninstallIntent, install: string) {
  const bundle = checkBundle(account, intent, install);
  ownedTree(account.home, join(bundle, 'runtime/bin'), account.uid);
  ownedTree(account.home, join(bundle, 'hostop'), account.uid);
  if (!(owned(join(bundle, 'runtime/bin/node'), account.uid, false).mode & 0o111))
    throw new OpError('hostop-uninstall-installation-invalid');
  owned(join(bundle, 'hostop/hostop.mjs'), account.uid, false);
  const invalid = () => { throw new OpError('hostop-uninstall-installation-invalid'); };
  const pending = [install];
  while (pending.length) {
    const dir = pending.pop()!;
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const anchor = `/proc/self/fd/${fd}`, st = fstatSync(fd);
      if (realpathSync(anchor) !== dir || st.uid !== account.uid || (st.mode & 0o022)) invalid();
      const dirParts = relative(install, dir).split(sep);
      if (dirParts.length === 2 && dirParts[1] !== '.dl') {
        const meta = ownedJson(join(anchor, '.release.json'), account.uid);
        if (meta?.version !== dirParts[1] || (meta.source?.type !== 'dev' && meta.source?.type !== 'channel') ||
            typeof meta.source.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(meta.source.sha256)) invalid();
      }
      for (const name of readdirSync(anchor)) {
        const path = join(dir, name), at = relative(install, path), st = lstatSync(join(anchor, name));
        if (at === 'current') {
          if (!st.isSymbolicLink() || st.uid !== account.uid || readlinkSync(join(anchor, name)) !== `releases/${intent.from}`) invalid();
          continue;
        }
        const parts = at.split(sep);
        if (parts[0] !== 'releases' || st.uid !== account.uid || (st.mode & 0o022)) invalid();
        if (parts.length <= 2 && (!st.isDirectory() || (parts.length === 2 && name !== '.dl' && !versionName(name)))) invalid();
        if (parts[1] === '.dl' && parts.length > 2) invalid();
        if (parts.length === 3 && !(st.isDirectory() ? /^(bin|runtime|station|hostop|web|workflows|units)$/.test(name) :
            name === '.release.json' || name === 'manifest.json')) invalid();
        if (st.isDirectory()) pending.push(path);
        else if (!st.isFile() || st.nlink !== 1) invalid();
      }
    } finally { closeSync(fd); }
  }
}

export function inspectRetirement(account: Account, intent: OrdinaryUninstallIntent, mounts = mountInfo): Retirement {
  const { install, entry } = accountPaths(account);
  ownedTree(account.home, dirname(install), account.uid);
  ownedTree(account.home, dirname(entry), account.uid);
  if (node(archivePath(install))) throw new OpError('hostop-uninstall-archive-exists');
  refuseMounts(account.home, [install, entry], mounts());
  const original = identity(install);
  inspectTree(account, intent, install);
  const bundle = identity(join(install, 'releases', intent.from));
  if (identity(install) !== original) throw new OpError('hostop-uninstall-retirement-mismatch');
  return { uid: account.uid, name: account.name, home: account.home, install: original, bundle, entry: checkEntry(entry, install, account.uid) };
}

const renameNoReplace = String.raw`
import ctypes, os, stat, sys
parent, uid, identity = sys.argv[1:]
uid = int(uid)
if uid == 0 or os.getuid() != uid or os.geteuid() != uid:
    sys.exit(1)
flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open('/', flags)
try:
    for part in parent[1:].split('/'):
        child = os.open(part, flags, dir_fd=fd)
        os.close(fd)
        fd = child
    info = os.fstat(fd)
    if info.st_uid != uid or info.st_mode & 0o022:
        sys.exit(1)
    st = os.stat('polyforge', dir_fd=fd, follow_symlinks=False)
    if st.st_uid != uid or not stat.S_ISDIR(st.st_mode) or st.st_mode & 0o022 or f'{st.st_dev}:{st.st_ino}' != identity:
        sys.exit(1)
    # The kernel, not a prior existence check, must refuse an occupied slot.
    if ctypes.CDLL(None).renameat2(fd, b'polyforge', fd, b'polyforge.uninstalled', 1) != 0:
        sys.exit(1)
finally:
    os.close(fd)
`;

export async function retireOrdinaryInstall(account: Account, intent: OrdinaryUninstallIntent, run: HostOpRun, mounts = mountInfo) {
  const { uid, home } = account;
  if (process.platform !== 'linux' || uid <= 0 || process.getuid?.() !== uid || process.geteuid?.() !== uid || !versionName(intent.from))
    throw new OpError('hostop-uninstall-use-install-account');
  const { install, state, entry } = accountPaths(account), archive = archivePath(install), host = join(state, 'host');
  const record = run.read(), proof = record.ordinaryRetirement;
  if (record.kind !== 'uninstall' || record.phase !== 'running' || record.step !== 'ordinary-cleanup' || !record.requestsClosed ||
      record.id !== intent.id || record.from !== intent.from || record.source?.type !== intent.source.type || record.source.sha256 !== intent.source.sha256 ||
      record.client !== intent.client || JSON.stringify(record.cmd) !== JSON.stringify(intent.cmd) ||
      !proof || proof.uid !== uid || proof.name !== account.name || proof.home !== home ||
      ![proof.install, proof.bundle, proof.entry].every(value => typeof value === 'string' && /^\d+:\d+$/.test(value)) ||
      (proof.removingEntry && proof.moving !== true)) throw new OpError('hostop-uninstall-retirement-mismatch');
  ownedTree(home, host, uid);
  validHold(owned(join(host, 'hold'), uid, false), uid);
  ownedTree(home, dirname(entry), uid);
  ownedTree(home, dirname(install), uid);
  refuseMounts(home, [install, archive, entry], mounts());
  const active = node(install), stored = node(archive), wrapper = node(entry);
  if (active && stored) throw new OpError('hostop-uninstall-archive-exists');
  if ((!active && proof.moving !== true) || (!wrapper && proof.removingEntry !== true) || (active && proof.removingEntry))
    throw new OpError('hostop-uninstall-retirement-mismatch');
  if (wrapper && checkEntry(entry, install, uid) !== proof.entry) throw new OpError('hostop-uninstall-retirement-mismatch');
  if (active) {
    if (!wrapper || identity(install) !== proof.install) throw new OpError('hostop-uninstall-retirement-mismatch');
    inspectTree(account, intent, install);
    if (identity(join(install, 'releases', intent.from)) !== proof.bundle) throw new OpError('hostop-uninstall-retirement-mismatch');
    run.update({ ordinaryRetirement: { ...proof, moving: true } });
    const result = await command('/usr/bin/python3', ['-I', '-S', '-c', renameNoReplace, dirname(install), String(uid), proof.install], '/');
    if (result.code) throw new OpError('hostop-uninstall-retirement-failed');
  }
  run.read();
  if (node(install) || !node(archive) || identity(archive) !== proof.install) throw new OpError('hostop-uninstall-retirement-mismatch');
  refuseMounts(home, [archive, entry], mounts());
  inspectTree(account, intent, archive);
  if (identity(join(archive, 'releases', intent.from)) !== proof.bundle) throw new OpError('hostop-uninstall-retirement-mismatch');
  sync(dirname(install));
  ownedTree(home, dirname(entry), uid);
  const parent = openSync(dirname(entry), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const anchored = `/proc/self/fd/${parent}`;
    const st = fstatSync(parent);
    if (realpathSync(anchored) !== dirname(entry) || st.uid !== uid || (st.mode & 0o022))
      throw new OpError('hostop-uninstall-retirement-mismatch');
    const pinnedEntry = join(anchored, 'pf');
    if (node(pinnedEntry)) {
      if (checkEntry(pinnedEntry, install, uid) !== proof.entry) throw new OpError('hostop-uninstall-retirement-mismatch');
      if (!proof.removingEntry) run.update({ ordinaryRetirement: { ...proof, moving: true, removingEntry: true } });
      if (checkEntry(pinnedEntry, install, uid) !== proof.entry || identity(pinnedEntry) !== proof.entry)
        throw new OpError('hostop-uninstall-retirement-mismatch');
      unlinkSync(pinnedEntry);
    } else if (!proof.removingEntry) throw new OpError('hostop-uninstall-retirement-mismatch');
    fsyncSync(parent);
    if (realpathSync(anchored) !== dirname(entry) || node(pinnedEntry) || node(install) || identity(archive) !== proof.install)
      throw new OpError('hostop-uninstall-retirement-mismatch');
  } finally { closeSync(parent); }
  return 'installation-retained' as const;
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
    async preflight(intent, mayHaveHold) {
      const retirement = checkOrdinaryUninstallInstall(account, intent, mayHaveHold);
      const spec = renderRootSetup(account);
      if (!installed(`/etc/systemd/system/${units[0]}`, spec.hub, 0o644) ||
          !installed(`/etc/systemd/system/${units[1]}`, spec.station, 0o644)) throw new OpError('hostop-uninstall-unit-missing');
      const available = await command('/usr/bin/python3', ['-I', '-S', '-c', 'import ctypes; ctypes.CDLL(None).renameat2'], '/');
      if (available.code !== 0) throw new OpError('hostop-uninstall-retirement-unavailable');
      return retirement;
    },
    async cleanupKeepData(intent, run) {
      const current = await lookupAccount(String(uid));
      if (current.name !== account.name || current.uid !== uid || current.home !== account.home)
        throw new OpError('hostop-uninstall-use-install-account');
      return retireOrdinaryInstall(current, intent, run);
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
