import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseCli } from './cli.ts';
import { darwinAccount, darwinServices } from './darwin.ts';
import { accountPaths, command, linuxPlatform, lookupAccount, requireRootControlled, resolveApprovedSetupAccount, rootSetup, versionName } from './linux.ts';
import { OpError, runLifecycle } from './operations.ts';
import { claimHostOp, readHostOp, requestHostOp } from './state.ts';
import { retireStep, runUninstall } from './uninstall.ts';
import { retiredInstall, rootUninstallPlatform } from './uninstall-linux.ts';
import { runOrdinaryUninstall } from './ordinary-uninstall.ts';
import { ordinaryUninstallInput } from './ordinary-uninstall-input.ts';
import { linuxOrdinaryUninstallPlatform } from './ordinary-uninstall-linux.ts';

async function main(argv: string[]) {
  const uid = process.getuid?.();
  const darwin = process.platform === 'darwin';
  if ((process.platform !== 'linux' && !darwin) || uid === undefined) throw new OpError('hostop-platform-unsupported');
  const args = parseCli(argv);
  // The Mac host is this account's app-supervised local host: no root setup, no uninstall script.
  if (darwin && (args.kind === 'root-setup' || args.kind === 'uninstall' || uid === 0)) throw new OpError('hostop-platform-unsupported');
  if (args.kind === 'root-setup') {
    if (uid !== 0 || process.geteuid?.() !== 0) throw new OpError('hostop-root-required');
    requireRootControlled(process.execPath);
    requireRootControlled(process.argv[1]);
    const account = await resolveApprovedSetupAccount(args.expected, { uid: process.env.SUDO_UID, name: process.env.SUDO_USER });
    await rootSetup(account, args.remote);
    return 0;
  }
  const sudoUid = process.env.SUDO_UID;
  if ((uid === 0 || args.kind === 'request') && sudoUid && sudoUid !== String(uid)) throw new OpError('hostop-lifecycle-use-install-account');
  if (args.kind === 'request' && process.geteuid?.() !== uid) throw new OpError('hostop-lifecycle-use-install-account');
  if (args.kind === 'uninstall' && process.geteuid?.() !== uid) throw new OpError('hostop-uninstall-root-required');
  const account = darwin ? darwinAccount(uid) : await lookupAccount(String(uid));
  const paths = accountPaths(account);
  const hostDir = join(paths.state, 'host');
  const release = (v: string) => join(paths.install, 'releases', v);
  const cmd = [process.execPath, process.argv[1], ...argv.filter(a => a !== '--resume')];
  const validateEntry = (v: string) => {
    if (!versionName(v) || cmd[0] !== join(release(v), 'runtime/bin/node') || cmd[1] !== join(release(v), 'hostop/hostop.mjs')) throw new OpError('hostop-use-versioned-bundle');
    if (uid === 0) {
      requireRootControlled(cmd[0]);
      requireRootControlled(cmd[1]);
    }
  };
  const validDirectory = (st: ReturnType<typeof lstatOptional>) => st?.isDirectory() && st.uid === uid && !(st.mode & 0o022);
  if (args.kind === 'install' && !args.resume) mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  if (args.kind === 'request') validateEntry(basename(dirname(dirname(cmd[1]))));
  const stateDir = lstatOptional(paths.state);
  if (stateDir || args.kind !== 'request') {
    if (!validDirectory(stateDir)) throw new OpError('hostop-state-directory-invalid');
    if (uid === 0) requireRootControlled(paths.state);
  }
  const hostStat = stateDir && lstatOptional(hostDir);
  if (hostStat && !validDirectory(hostStat)) throw new OpError('hostop-host-directory-invalid');
  if (args.kind === 'request') {
    // This local CLI shares the install UID's authority; it does not add a station or network endpoint.
    const accepted = !!hostStat && requestHostOp(hostDir, args.id, args.attempt, args.action);
    process.stdout.write(accepted ? '{"status":"accepted"}\n' : '{"status":"stale"}\n');
    return accepted ? 0 : 1;
  }
  const active = readHostOp(hostDir);
  if (args.kind === 'uninstall') {
    if (uid !== 0) {
      validateEntry(args.from);
      if (!hostStat || !/^[a-f0-9]{32}$/.test(args.id)) throw new OpError('hostop-invalid-operation');
      const source = args.resume && active?.id === args.id ? active.source : releaseSource(release(args.from), args.from);
      if (!source) throw new OpError('hostop-release-provenance-invalid');
      const disconnected = new AbortController();
      const stop = () => disconnected.abort();
      process.stdin.once('end', stop).once('close', stop).once('error', stop).resume();
      try {
        const result = await runOrdinaryUninstall({ ...args, source, cmd }, await linuxOrdinaryUninstallPlatform(),
          ordinaryUninstallInput(process.stdin, process.stdout), disconnected.signal);
        return result.status === 'committed' || (result.status === 'finished' && result.terminal.ev === 'committed') ? 0 : 1;
      } finally { process.stdin.pause(); }
    }
    const archive = retiredInstall(paths.install);
    const expected = [join(release(args.from), 'runtime/bin/node'), join(release(args.from), 'hostop/hostop.mjs'), ...cmd.slice(2)];
    const original = cmd[0] === expected[0] && cmd[1] === expected[1];
    const archiveRelease = join(archive, 'releases', args.from);
    const archived = args.resume && !lstatOptional(paths.install) &&
      (!active || (active.id === args.id && active.kind === 'uninstall' && active.step === retireStep)) &&
      cmd[0] === join(archiveRelease, 'runtime/bin/node') && cmd[1] === join(archiveRelease, 'hostop/hostop.mjs');
    if (!hostStat || (!original && !archived)) throw new OpError('hostop-use-versioned-bundle');
    requireRootControlled(cmd[0]);
    requireRootControlled(cmd[1]);
    const manifestDir = archived ? archiveRelease : release(args.from);
    const manifest = join(manifestDir, '.release.json');
    if (!lstatOptional(manifest)?.isFile()) throw new OpError('hostop-release-provenance-invalid');
    requireRootControlled(manifest);
    const source = releaseSource(manifestDir, args.from);
    if (args.resume && (active?.id === args.id || archived)) {
      const last = join(hostDir, 'host-op.last.json');
      const record = active ?? (lstatOptional(last)?.isFile() ? JSON.parse(readFileSync(last, 'utf8')) as typeof active : null);
      if (record?.id !== args.id || record.kind !== 'uninstall' || JSON.stringify(record.cmd) !== JSON.stringify(expected))
        throw new OpError('hostop-resume-argv-mismatch');
      if (record.source?.type !== source.type || record.source.sha256 !== source.sha256)
        throw new OpError('hostop-release-provenance-invalid');
    }
    const result = args.resume ? claimHostOp(hostDir, { id: args.id, resume: true }) :
      claimHostOp(hostDir, { id: args.id, kind: 'uninstall', from: args.from, cmd: expected, client: args.client, source });
    if (result.status === 'finished') return result.terminal.ev === 'committed' ? 0 : 1;
    if (result.status === 'busy' || result.status === 'blocked') return 1;
    return await runUninstall(result.run, rootUninstallPlatform(account, paths, args.from)) === 'committed' ? 0 : 1;
  }
  const p = darwin ? linuxPlatform(account, args, command, darwinServices(account.home)) : linuxPlatform(account, args);
  // A fresh install cannot safely adopt an earlier transaction until it supports inherited snapshots.
  if (!args.resume && args.kind === 'install' && active?.phase === 'stuck') throw new OpError('hostop-resume-stuck-operation');
  if (args.resume && active?.id === args.id && JSON.stringify(active.cmd) !== JSON.stringify(cmd)) throw new OpError('hostop-resume-argv-mismatch');
  const from = args.resume && active?.id === args.id ? active.from ?? '' : p.current();
  const invoking = args.kind === 'rollback' ? from : args.to;
  if (!args.resume || active?.id === args.id) validateEntry(invoking);
  const result = args.resume ? claimHostOp(hostDir, { id: args.id, resume: true }) :
    claimHostOp(hostDir, { id: args.id, kind: args.kind, cmd, client: args.client, to: args.to, ...(from ? { from } : {}),
      source: releaseSource(release(args.to), args.to) });
  if (result.status === 'finished') return result.terminal.ev === 'committed' ? 0 : 1;
  if (result.status === 'busy' || result.status === 'blocked') return 1;
  return await runLifecycle(result.run, p, { rollbackSnapshot: args.rollbackSnapshot }) === 'committed' ? 0 : 1;
}

function releaseSource(release: string, version: string): { type: 'channel' | 'dev'; sha256: string } {
  const metadata = JSON.parse(readFileSync(join(release, '.release.json'), 'utf8'));
  const source = metadata?.source;
  if (metadata?.version !== version || (source?.type !== 'channel' && source?.type !== 'dev') ||
      typeof source.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source.sha256)) throw new OpError('hostop-release-provenance-invalid');
  return { type: source.type, sha256: source.sha256 };
}

function lstatOptional(path: string) {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; }
}

void main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
  process.stderr.write(`${error instanceof OpError ? error.message : 'hostop-cannot-run'}\n`);
  process.exitCode = 2;
});
