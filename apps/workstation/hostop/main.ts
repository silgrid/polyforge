import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseCli } from './cli.ts';
import { accountPaths, linuxPlatform, lookupAccount, requireRootControlled, rootSetup, versionName } from './linux.ts';
import { OpError, runLifecycle } from './operations.ts';
import { claimHostOp, readHostOp, requestHostOp } from './state.ts';

async function main(argv: string[]) {
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || uid === undefined) throw new OpError('hostop-platform-unsupported');
  const args = parseCli(argv);
  if (args.kind === 'root-setup') {
    if (uid !== 0) throw new OpError('hostop-root-required');
    requireRootControlled(process.execPath);
    requireRootControlled(process.argv[1]);
    const account = await lookupAccount(args.account);
    if (account.uid === 0 || (process.env.SUDO_UID !== undefined && process.env.SUDO_UID !== String(account.uid))) throw new OpError('hostop-root-account-mismatch');
    await rootSetup(account, args.remote);
    return 0;
  }
  const sudoUid = process.env.SUDO_UID;
  if ((uid === 0 || args.kind === 'request') && sudoUid && sudoUid !== String(uid)) throw new OpError('hostop-lifecycle-use-install-account');
  if (args.kind === 'request' && process.geteuid?.() !== uid) throw new OpError('hostop-lifecycle-use-install-account');
  const account = await lookupAccount(String(uid));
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
  const p = linuxPlatform(account, args);
  const active = readHostOp(hostDir);
  // A fresh install cannot safely adopt an earlier transaction until it supports inherited snapshots.
  if (!args.resume && args.kind === 'install' && active?.phase === 'stuck') throw new OpError('hostop-resume-stuck-operation');
  if (args.resume && active?.id === args.id && JSON.stringify(active.cmd) !== JSON.stringify(cmd)) throw new OpError('hostop-resume-argv-mismatch');
  const from = args.resume && active?.id === args.id ? active.from ?? '' : p.current();
  const invoking = args.kind === 'rollback' ? from : args.to;
  if (!args.resume || active?.id === args.id) validateEntry(invoking);
  const result = args.resume ? claimHostOp(hostDir, { id: args.id, resume: true }) : (() => {
    const metadata = JSON.parse(readFileSync(join(release(args.to), '.release.json'), 'utf8'));
    const source = metadata?.source;
    if (metadata?.version !== args.to || (source?.type !== 'channel' && source?.type !== 'dev') ||
        typeof source.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source.sha256)) throw new OpError('hostop-release-provenance-invalid');
    return claimHostOp(hostDir, { id: args.id, kind: args.kind, cmd, client: args.client, to: args.to, ...(from ? { from } : {}),
      source: { type: source.type, sha256: source.sha256 } });
  })();
  if (result.status === 'finished') return result.terminal.ev === 'committed' ? 0 : 1;
  if (result.status === 'busy' || result.status === 'blocked') return 1;
  return await runLifecycle(result.run, p, { rollbackSnapshot: args.rollbackSnapshot }) === 'committed' ? 0 : 1;
}

function lstatOptional(path: string) {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; }
}

void main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
  process.stderr.write(`${error instanceof OpError ? error.message : 'hostop-cannot-run'}\n`);
  process.exitCode = 2;
});
