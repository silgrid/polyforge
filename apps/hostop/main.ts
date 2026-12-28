import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { HostOpKind } from '@polyforge/host';
import { runAihubOp } from './aihub.ts';
import { isAihubOp, parseCli } from './cli.ts';
import { darwinAccount, darwinServices, darwinUninstallPlatform } from './darwin.ts';
import { accountPaths, command, hostPlatform, nssAccount, versionName } from './linux.ts';
import { OpError, runLifecycle } from './operations.ts';
import { runReaddressOp } from './readdress.ts';
import { claimHostOp, readHostOp, requestHostOp, type HostOpRun } from './state.ts';
import { hostStatus, startHost, supervise } from './supervisor.ts';
import { runUninstall } from './uninstall.ts';
import { uninstallPlatform } from './uninstall-linux.ts';

async function main(argv: string[]) {
  const uid = process.getuid?.();
  const darwin = process.platform === 'darwin';
  if ((process.platform !== 'linux' && !darwin) || uid === undefined) throw new OpError('hostop-platform-unsupported');
  const args = parseCli(argv);
  // The Mac host belongs to the app of the account that runs it: no root, no system files.
  if (darwin && uid === 0) throw new OpError('hostop-platform-unsupported');
  const sudoUid = process.env.SUDO_UID;
  if ((uid === 0 || args.kind === 'request') && sudoUid && sudoUid !== String(uid)) throw new OpError('hostop-lifecycle-use-install-account');
  if (process.geteuid?.() !== uid) throw new OpError('hostop-lifecycle-use-install-account');
  const account = darwin ? darwinAccount(uid) : await nssAccount(String(uid));
  const paths = accountPaths(account);
  const hostDir = join(paths.state, 'host');
  const release = (v: string) => join(paths.install, 'releases', v);
  const cmd = [process.execPath, process.argv[1], ...argv.filter(a => a !== '--resume')];
  const validateEntry = (v: string) => {
    if (!versionName(v) || cmd[0] !== join(release(v), 'runtime/bin/node') || cmd[1] !== join(release(v), 'hostop/hostop.mjs')) throw new OpError('hostop-use-versioned-bundle');
  };
  const resolvePath = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  const currentVersion = () => {
    try {
      const target = readlinkSync(join(paths.install, 'current')), v = target.slice('releases/'.length);
      return target === `releases/${v}` && versionName(v) ? v : undefined;
    } catch { return undefined; }
  };
  const validateCurrentEntry = () => {
    const v = currentVersion();
    const node = join(paths.install, 'current/runtime/bin/node'), script = join(paths.install, 'current/hostop/hostop.mjs');
    if (!v || (cmd[0] !== node && cmd[0] !== join(release(v), 'runtime/bin/node')) || cmd[1] !== script ||
        resolvePath(cmd[1]) !== join(release(v), 'hostop/hostop.mjs')) throw new OpError('hostop-use-versioned-bundle');
  };
  const validateReleaseEntry = () => {
    const nodePath = resolvePath(cmd[0]), scriptPath = resolvePath(cmd[1]);
    const prefix = `${join(paths.install, 'releases')}/`;
    if (!nodePath.startsWith(prefix) || !scriptPath.startsWith(prefix)) throw new OpError('hostop-use-versioned-bundle');
    const v = nodePath.slice(prefix.length).split('/')[0];
    if (!versionName(v) || nodePath !== join(release(v), 'runtime/bin/node') ||
        scriptPath !== join(release(v), 'hostop/hostop.mjs')) throw new OpError('hostop-use-versioned-bundle');
  };
  if (args.kind === 'status' || args.kind === 'start-host') {
    validateReleaseEntry();
    const result = args.kind === 'status' ? await hostStatus(account, paths) : await startHost(account, paths);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  }
  if (args.kind === 'supervise') {
    validateCurrentEntry();
    if (args.state !== paths.state) throw new OpError('hostop-state-invalid');
    return await supervise(account, paths);
  }
  if (args.kind === 'request') {
    validateEntry(cmd[1].split('/').at(-3) ?? '');
    // This local CLI shares the install UID's authority; it adds no station or network endpoint.
    const accepted = !!lstatOptional(hostDir) && requestHostOp(hostDir, args.id, args.attempt, args.action);
    process.stdout.write(accepted ? '{"status":"accepted"}\n' : '{"status":"stale"}\n');
    return accepted ? 0 : 1;
  }
  if (args.kind === 'install' && !args.resume) mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const active = readHostOp(hostDir);
  /** Claims this operation on version v (or resumes it) and carries it out: 0 once it is committed. */
  const claim = async (kind: HostOpKind, v: string, work: (run: HostOpRun) => Promise<string>, versions: { from?: string; to?: string } = { from: v }) => {
    const result = claimHostOp(hostDir, args.resume ? { id: args.id, resume: true } :
      { id: args.id, kind, cmd, client: args.client, ...versions, source: releaseSource(release(v), v) });
    if (result.status === 'finished') return result.terminal.ev === 'committed' ? 0 : 1;
    if (result.status === 'busy' || result.status === 'blocked') return 1;
    return await work(result.run) === 'committed' ? 0 : 1;
  };
  if (args.kind === 'uninstall') {
    validateEntry(args.from);
    if (!lstatOptional(hostDir)) throw new OpError('hostop-invalid-operation');
    return await claim('uninstall', args.from, run =>
      runUninstall(run, darwin ? darwinUninstallPlatform(account, paths, args.from) : uninstallPlatform(account, paths, args.from), { deleteData: args.deleteData }));
  }
  const platform = (options: { kind: string; id: string; port?: number; aihubPort?: number; address?: string }) =>
    darwin ? hostPlatform(account, options, command, darwinServices(paths.state)) : hostPlatform(account, options);
  /** The version the operation starts from; a resumed one keeps its own. `invoking` picks the version this program must be. */
  const startingVersion = (p: ReturnType<typeof platform>, invoking = (from: string) => from) => {
    const resumed = args.resume && active?.id === args.id;
    if (resumed && JSON.stringify(active.cmd) !== JSON.stringify(cmd)) throw new OpError('hostop-resume-argv-mismatch');
    const from = resumed ? active.from ?? '' : p.current();
    if (!args.resume || resumed) validateEntry(invoking(from));
    return from;
  };
  if (args.kind === 'readdress') {
    const p = platform({ kind: args.kind, id: args.id });
    return await claim('readdress', startingVersion(p), run => runReaddressOp(run, p, { address: args.address, ...(args.rotateCert && { rotateCert: true }) }));
  }
  if (isAihubOp(args)) {
    const p = platform({ kind: args.kind, id: args.id });
    return await claim(args.kind, startingVersion(p), run => runAihubOp(run, p, { snapshot: args.snapshot }));
  }
  const p = platform(args);
  const from = startingVersion(p, v => args.kind === 'rollback' ? v : args.to);
  return await claim(args.kind, args.to, run => runLifecycle(run, p, { rollbackSnapshot: args.rollbackSnapshot }), { to: args.to, ...(from ? { from } : {}) });
}

function releaseSource(release: string, version: string): { type: 'channel'; sha256: string } {
  const metadata = JSON.parse(readFileSync(join(release, '.release.json'), 'utf8'));
  const source = metadata?.source;
  if (metadata?.version !== version || source?.type !== 'channel' ||
      typeof source.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source.sha256)) throw new OpError('hostop-release-provenance-invalid');
  return { type: 'channel', sha256: source.sha256 };
}

function lstatOptional(path: string) {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; }
}

void main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
  // A parse error quotes the unreadable record, so only its code is printed.
  process.stderr.write(`${error instanceof OpError ? error.message : error instanceof SyntaxError ? 'hostop-cannot-run' :
    `hostop-cannot-run: ${error instanceof Error ? error.message : String(error)}`}\n`);
  process.exitCode = 2;
});
