import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCli } from './cli.ts';
import { darwinAccount, darwinServices, darwinUninstallPlatform } from './darwin.ts';
import { accountPaths, command, linuxPlatform, nssAccount, requireRootControlled, rootSetup, versionName } from './linux.ts';
import { OpError, runLifecycle } from './operations.ts';
import { claimHostOp, readHostOp, requestHostOp } from './state.ts';
import { needsSudo, runUninstall } from './uninstall.ts';
import { uninstallPlatform } from './uninstall-linux.ts';

async function main(argv: string[]) {
  const uid = process.getuid?.();
  const darwin = process.platform === 'darwin';
  if ((process.platform !== 'linux' && !darwin) || uid === undefined) throw new OpError('hostop-platform-unsupported');
  const args = parseCli(argv);
  // The Mac host belongs to the app of the account that runs it: no root, no system files.
  if (darwin && (args.kind === 'root-setup' || uid === 0)) throw new OpError('hostop-platform-unsupported');
  if (args.kind === 'root-setup') {
    if (uid !== 0 || process.geteuid?.() !== 0) throw new OpError('hostop-root-required');
    requireRootControlled(process.execPath);
    requireRootControlled(process.argv[1]);
    await rootSetup(await nssAccount(args.account), args.remote);
    return 0;
  }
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
  if (args.kind === 'request') {
    validateEntry(cmd[1].split('/').at(-3) ?? '');
    // This local CLI shares the install UID's authority; it does not add a station or network endpoint.
    const accepted = !!lstatOptional(hostDir) && requestHostOp(hostDir, args.id, args.attempt, args.action);
    process.stdout.write(accepted ? '{"status":"accepted"}\n' : '{"status":"stale"}\n');
    return accepted ? 0 : 1;
  }
  if (args.kind === 'install' && !args.resume) mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const active = readHostOp(hostDir);
  if (args.kind === 'uninstall') {
    validateEntry(args.from);
    if (!lstatOptional(hostDir)) throw new OpError('hostop-invalid-operation');
    const result = args.resume ? claimHostOp(hostDir, { id: args.id, resume: true }) :
      claimHostOp(hostDir, { id: args.id, kind: 'uninstall', from: args.from, cmd, client: args.client, source: releaseSource(release(args.from), args.from) });
    if (result.status === 'finished') return result.terminal.ev === 'committed' ? 0 : 1;
    if (result.status === 'busy' || result.status === 'blocked') return 1;
    const outcome = await runUninstall(result.run, darwin ? darwinUninstallPlatform(account, paths, args.from) : uninstallPlatform(account, paths, args.from));
    // Exit 3 asks the client for the root uninstall program, then the same operation with --resume.
    return outcome === 'committed' ? 0 : outcome === needsSudo ? 3 : 1;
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
