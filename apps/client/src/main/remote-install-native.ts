import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BaseWindow, WebContents, WebFrameMain } from 'electron';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { NATIVE_MIN_HOST, NativeClientError, NativeRemote, tailnetName } from '../shared/native-remote.ts';
import type { NativeDeps, NativeIntent, NativeOp, NativeRequestAction, NativeRequestTarget, NativeStart, RootUpgradeProof } from '../shared/native-remote.ts';
import { isRecord } from '../shared/wire.ts';
import { channelOf, type webFetch } from './channel.ts';
import { readNativeHostCatalogue } from './native-host-catalogue.ts';
import type { nativeSudoPrompt } from './native-sudo-prompt.ts';
import type { NativeSetupRequest } from './native-sudo-approval.ts';
import type { HeldDevBuild } from './root-setup-staging.ts';
import { prepareHostOpRelease } from './hostop-artifact.ts';
import { nativeIntentKey, ordinaryInstallFlow, type NativeSetupApproval } from './native-ordinary-install.ts';
import { ordinaryUninstallFlow } from './native-ordinary-uninstall.ts';
import { pollHostOp, readHostOpFiles, readHostOpReleaseSource, readIdleRootHistory, resumeHostOp, retiredInstall, rootInstall, startHostOp, verifyRelease } from './hostop-transport.ts';
import type { HostOpInspection, HostOpRequest, HostOpResume } from './hostop-transport.ts';
import { inspectUninstall, lifecycleRequestOffer, sendLifecycleRequest, verifyUninstallStart } from './remote-install-lifecycle.ts';
import { privateDirectory, readPrivateFile, writePrivateAtomic } from './private-file.ts';
import type { SshConnection } from './ssh-session.ts';

const blocked = {
  busy: '主机有另一项操作正在进行。', 'pid-unknown': '无法确认主机操作进程；没有重跑。',
  'command-mismatch': '操作记录和已确认的命令不符；没有重跑。', 'retry-limit': '同一步骤连续中断，已停止自动重跑。',
} as const;

export function nativeProgress(inspection: HostOpInspection, resume: (decision: HostOpResume) => Promise<void>,
  op?: HostOpRequest): Awaited<ReturnType<NativeDeps['poll']>> {
  const { status, events } = inspection;
  switch (status) {
    case 'terminal': {
      const { ev, code, attempt } = inspection.event;
      if (op?.kind !== 'uninstall') return { status: ev, events };
      const codes = new Set(events.filter(event => event.attempt === attempt && event.ev === 'skip').map(event => event.code));
      const unchanged = [codes.has('hostop-serve-node-changed') && '节点名称已变更，Serve 映射未改动。',
        codes.has('hostop-serve-443-not-owned') && 'Serve 443 不属于该主机，未改动。',
        codes.has('hostop-serve-8443-not-owned') && 'Serve 8443 不属于该主机，未改动。'].filter(Boolean).join(' ');
      const reason = ev === 'committed' && code === 'hostop-installation-retained' ?
        `服务已卸载；数据、工作空间和主机列表条目保留。安装文件留在 ${retiredInstall}，未清理。` :
        ev === 'rolled-back' && code === 'cancelled' ? '卸载已取消，主机保留。' :
        ev === 'failed' ? '卸载失败；主机列表条目未移除，请查看步骤与诊断。' : '卸载终态未确认留档结果，请查看日志。';
      return { status: ev, reason: [reason, unchanged].filter(Boolean).join(' '), events };
    }
    case 'running': case 'waiting': case 'stuck': return { status, events };
    case 'resume': return { status: 'running', events, resume: { run: () => resume(inspection), recovery: inspection.recovery } };
    case 'busy': case 'pid-unknown': case 'command-mismatch': case 'retry-limit':
      return { status: 'blocked', reason: blocked[status], events };
    default: throw new NativeClientError('客户端无法识别主机操作状态；未尝试重跑。');
  }
}

const execute = promisify(execFile);
async function tailscale(args: string[]) {
  const commands = process.platform === 'darwin' ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale'] : ['tailscale'];
  for (const command of commands) {
    try { return { ok: true, stdout: (await execute(command, args, { timeout: 5_000, maxBuffer: 1024 * 1024 })).stdout }; }
    catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') continue;
      return { ok: false };
    }
  }
}

async function localTailnet() {
  const result = await tailscale(['status', '--json']);
  if (!result?.ok) return;
  try {
    const status = JSON.parse(result.stdout!);
    return status.BackendState === 'Running' ? tailnetName(status.CurrentTailnet?.MagicDNSSuffix) : undefined;
  } catch { return undefined; }
}

export type NativeDesktop = {
  clientVersion: string;
  version(origin: string): Promise<unknown>;
  confirm(target: SshTarget, input: NativeStart | { kind: 'uninstall'; version: string }): Promise<boolean>;
  confirmRequest(target: SshTarget, request: NativeRequestAction, operation: NativeRequestTarget): Promise<boolean>;
};

type DesktopLogin = { desktop: NativeDesktop; userData: string; target: SshTarget; hostKey: SshHostKey;
  connection: SshConnection; open: NativeDeps['open'] };
type InputPolicy = (connection: SshConnection) => boolean;
export type LauncherSetupOrigin = Readonly<{
  parent: BaseWindow; contents: WebContents; frame: WebFrameMain; localUrl: string; replaced: AbortSignal; shown(): boolean;
}>;
export type LauncherSetupPolicy = Readonly<{ prompt: ReturnType<typeof nativeSudoPrompt> } & (
  { allowInput: InputPolicy; channel: 'rc' | 'release'; fetch: Parameters<typeof webFetch>[0]; pins?: typeof channelOf } |
  { pickBuild(parent: BaseWindow): Promise<HeldDevBuild | undefined>; retry: boolean })>;

type RootUpgradeActions = {
  prepare(version: string, live: () => boolean): Promise<RootUpgradeProof>;
  confirm(version: string): Promise<boolean>;
  activate(proof: RootUpgradeProof, live: () => boolean): Promise<void>;
};

/** Desktop only; the caller retains the pinned login and holds the host action slot for each async turn. */
export function rootUpgradeActivation(actions: RootUpgradeActions) {
  let candidate: { handle: string; proof: RootUpgradeProof; live: () => boolean } | undefined;
  let busy = false;
  return {
    async prepareRootUpgrade(version: string, authorized: () => boolean, scope: AbortSignal) {
      if (busy) throw new NativeClientError('主机还有操作正在进行。');
      const live = () => !scope.aborted && authorized();
      if (!live()) throw new NativeClientError('原生主机会话已失效。');
      busy = true;
      candidate = undefined;
      try {
        const proof = await actions.prepare(version, live);
        if (!live()) throw new NativeClientError('原生主机会话已失效。');
        const handle = randomBytes(16).toString('hex');
        candidate = { handle, proof, live };
        return { handle, version: proof.version, source: { type: 'dev' as const } };
      } finally { busy = false; }
    },
    dismissRootUpgrade(handle: string) {
      if (candidate?.handle !== handle) return false;
      candidate = undefined;
      return true;
    },
    async activateRootUpgrade(handle: string) {
      const current = candidate;
      if (busy || !current || current.handle !== handle) return false;
      const live = () => candidate === current && current.live();
      busy = true;
      try {
        if (!live() || !await actions.confirm(current.proof.version)) return false;
        if (!live()) throw new NativeClientError('原生主机会话已失效。');
        await actions.activate(current.proof, live);
        return true;
      } finally {
        candidate = undefined;
        busy = false;
      }
    },
  };
}

export function nativeUIFlow(input: DesktopLogin & {
  ordinaryApproval?: Omit<NativeSetupApproval, 'open' | 'channel'> & { channel?: NativeSetupApproval['channel']; allowInput: InputPolicy };
}) {
  const { desktop, userData, target, hostKey, connection, open, ordinaryApproval } = input;
  const transport = { exec: connection.execArgv.bind(connection) };
  const newId = () => `op_${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '')}Z_${randomBytes(8).toString('hex')}`;
  const dir = join(userData, 'native-operations');
  const path = join(dir, `${nativeIntentKey(target, hostKey)}.json`);
  async function readIntent(): Promise<NativeIntent | null> {
    if (!await privateDirectory(fs, dir, false)) return null;
    const bytes = await readPrivateFile(fs, path, 16 * 1024).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!bytes) return null;
    const intent: unknown = JSON.parse(bytes.toString('utf8'));
    if (!isRecord(intent) || !isRecord(intent.op)) throw new NativeClientError('无法确认保存的主机操作记录。');
    return intent as NativeIntent;
  }
  async function writeIntent(intent: NativeIntent) {
    await privateDirectory(fs, dir, true);
    await writePrivateAtomic(fs, path, Buffer.from(JSON.stringify(intent)));
  }
  const deps: NativeDeps = {
    ...transport,
    prepare: (dir, artifact, verifyBytes) =>
      prepareHostOpRelease({ exec: (argv, stdin) => transport.exec(argv, stdin, 660_000) }, dir, artifact, undefined, verifyBytes),
    inspectUninstall: () => inspectUninstall(transport),
    verifyUninstall: op => verifyUninstallStart(transport, op),
    request: (...args) => sendLifecycleRequest(transport, ...args),
    start: (op, beforeDispatch) => startHostOp(beforeDispatch ? {
      exec(argv, stdin) {
        if (argv[0] === '/usr/bin/systemd-run') beforeDispatch();
        else if (argv[0] !== '/bin/sh' || argv[3] !== 'hostop-release') throw new NativeClientError('无法确认升级派发入口。');
        return transport.exec(argv, stdin);
      },
    } : transport, 'linux-root', op),
    poll: async (hostDir, op, recovery) => {
      const inspection = await pollHostOp(transport, hostDir, op, recovery);
      return { ...nativeProgress(inspection, decision => resumeHostOp(transport, 'linux-root', op, decision), op),
        requestTarget: await lifecycleRequestOffer(transport, op, inspection) };
    },
    readIntent,
    writeIntent,
    async restoreUndispatchedIntent(op, previous) {
      if ((await readIntent())?.op.id !== op.id) return;
      if (previous) return writeIntent(previous);
      await fs.rm(path);
      const directory = await fs.open(dir, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    },
    newId,
    localTailnet,
    ping: async host => (await tailscale(['ping', '-c', '1', '--timeout', '3s', host]))?.ok,
    version: desktop.version,
    clientVersion: desktop.clientVersion,
    minHost: NATIVE_MIN_HOST,
    open,
  };
  const root = new NativeRemote(deps);
  const approvalLive = () => connection.alive && !!ordinaryApproval && ordinaryApproval.live() && ordinaryApproval.allowInput(connection);
  const setupChannel = ordinaryApproval && approvalLive() ? connection.nativeSetupChannel(target, hostKey, approvalLive) : undefined;
  const ordinary = target.user !== 'root' ? ordinaryInstallFlow({
    approval: ordinaryApproval && setupChannel ? {
      channel: ordinaryApproval.channel,
      signal: ordinaryApproval.signal,
      live: approvalLive,
      prompt: request => ordinaryApproval.prompt(request),
      open: setupChannel,
    } : undefined, transport, userData, target, hostKey, clientVersion: desktop.clientVersion, newId,
    reconciliation: {
      remembered: () => connection.matchesRememberedLogin(target, hostKey),
      exec: argv => transport.exec(argv, null, 5_000),
    },
    prepareTransport: { exec: (argv, stdin) => transport.exec(argv, stdin, 660_000) },
  }) : undefined;
  const ordinaryUninstall = ordinary && ordinaryUninstallFlow(connection, target, hostKey, ordinary.account, readIntent, writeIntent);
  async function ordinaryManagement() {
    if (!ordinary) throw new NativeClientError('需要普通 SSH 安装账户。');
    const account = { ...await ordinary.account(), user: target.user };
    const releases = `${account.home}/.local/lib/polyforge/releases`;
    const sameLogin = async () => {
      const fresh = await ordinary.account();
      if (fresh.uid !== account.uid || fresh.home !== account.home) throw new NativeClientError('SSH 安装账户已变更。');
    };
    const eligible = (op: NativeOp) => (op.kind === 'upgrade' || op.kind === 'rollback') &&
      op.releaseDir === `${releases}/${op.kind === 'upgrade' ? op.to : op.releaseDir.split('/').at(-1)}`;
    return new NativeRemote({ ...deps, inspectUninstall: undefined, verifyUninstall: undefined,
      async prepare(dir, artifact) {
        await sameLogin();
        return prepareHostOpRelease({ exec: (argv, stdin) => transport.exec(argv, stdin, 660_000) }, dir, artifact,
          { uid: account.uid, home: account.home, upgrade: true });
      },
      async start(op) {
        if (!eligible(op)) throw new NativeClientError('不支持此普通账户操作。');
        await sameLogin();
        await startHostOp(transport, 'linux-user', op, account.uid);
      },
      async poll(hostDir, op, recovery) {
        if (op.kind === 'uninstall' && ordinaryUninstall) return ordinaryUninstall.poll(op, (await readIntent())?.ordinaryUninstallUid);
        if (!eligible(op)) return { status: 'blocked', events: [], reason: '不能确认原普通账户操作。' };
        const inspection = await pollHostOp(transport, hostDir, op, recovery, true);
        if (inspection.status === 'resume') return {
          status: 'blocked', events: inspection.events, retryOperation: true,
          reason: '主机操作中断，可以重试原操作。',
          resume: { recovery: inspection.recovery, async run() {
            await sameLogin();
            await resumeHostOp(transport, 'linux-user', op, inspection, account.uid);
          } },
        };
        if (inspection.status === 'waiting') {
          const files = await readHostOpFiles(transport, hostDir, op.id);
          if (files.stateJson === null && !files.eventJsonl) return {
            status: 'blocked', events: [], retryOperation: true, reason: '主机尚未记录此操作，可以重试原操作。',
          };
        }
        return { ...nativeProgress(inspection, async () => {}, op),
          requestTarget: await lifecycleRequestOffer(transport, op, inspection, releases) };
      },
      async request(hostDir, op, shown, action) {
        if (!eligible(op)) return false;
        await sameLogin();
        return sendLifecycleRequest(transport, hostDir, op, shown, action, releases);
      },
    }, account);
  }
  const pinnedTarget = Object.freeze({ ...target }), pinnedKey = Object.freeze({ ...hostKey });
  const policy = (version: string, live: () => boolean): Parameters<NativeRemote['prepareUpgrade']>[1] => ({
    live,
    async observe(current, prepared) {
      const currentSource = await readHostOpReleaseSource(transport, 'linux-root', `${rootInstall}/releases/${current}`, current);
      if (prepared) await verifyRelease(transport, 'linux-root', prepared.releaseDir, version, prepared.releaseSource, prepared);
      const history = await readIdleRootHistory(transport, prepared && { version, source: prepared.releaseSource });
      return { currentSource, history };
    },
  });
  const upgrade = rootUpgradeActivation({
    prepare: (version, live) => root.prepareUpgrade(version, policy(version, live)),
    confirm: version => desktop.confirm(pinnedTarget, { kind: 'upgrade', version }),
    activate: (proof, live) => root.activatePreparedUpgrade(proof, policy(proof.version, live)),
  });
  return { root, ordinary, ordinaryManagement, ordinaryUninstall, async ordinaryProgress() {
    const intent = await readIntent();
    if (intent?.op.kind === 'uninstall') return ordinaryUninstall?.poll(intent.op, intent.ordinaryUninstallUid);
    if (intent) return (await ordinaryManagement()).poll();
    return ordinary?.poll();
  }, async hasOrdinaryUninstall() { return (await readIntent())?.op.kind === 'uninstall'; }, ...upgrade,
    prepareRootUpgrade: (version: string, authorized: () => boolean, scope: AbortSignal) => upgrade.prepareRootUpgrade(version,
      () => connection.matchesPinnedRootLogin(pinnedTarget, pinnedKey) && authorized(), scope),
  };
}

/** Main only. The caller must capture the shown app-owned launcher at its sender guard and retain the same pinned login. */
export async function startOrdinaryFromLauncher(input: DesktopLogin, source: LauncherSetupOrigin, signal: AbortSignal, policy?: LauncherSetupPolicy) {
  const { desktop, connection } = input;
  const { contents, frame, parent, localUrl } = source;
  const scope = AbortSignal.any([signal, source.replaced]);
  const target = Object.freeze({ ...input.target }), hostKey = Object.freeze({ ...input.hostKey });
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const live = () => !stop.signal.aborted && !scope.aborted && connection.alive && !parent.isDestroyed() &&
    !contents.isDestroyed() && contents.mainFrame === frame && frame.url === localUrl && source.shown();
  const unavailable = () => new NativeClientError('普通账户首装缺少受信的批准通道。');
  if (!policy || target.user === 'root' || !live()) throw unavailable();
  const allowInput = 'pickBuild' in policy ? () => connection.matchesRememberedLogin(target, hostKey) : policy.allowInput;
  if (!allowInput(connection) || !connection.nativeSetupChannel(target, hostKey, live)) throw unavailable();
  const approval = { live, signal: stop.signal, allowInput,
    prompt: (request: NativeSetupRequest) => policy.prompt(request, { parent, signal: stop.signal, live: () => live() && allowInput(connection) }) };
  contents.on('did-start-navigation', cancel);
  contents.once('destroyed', cancel);
  contents.once('render-process-gone', cancel);
  parent.once('closed', cancel);
  parent.once('hide', cancel);
  scope.addEventListener('abort', cancel, { once: true });
  void connection.closed.then(cancel);
  try {
    if ('pickBuild' in policy) {
      const { root, ordinary } = nativeUIFlow({ ...input, target, hostKey, ordinaryApproval: approval });
      if (!ordinary) throw unavailable();
      const checks = await root.preflight({ ...await ordinary.account(), user: target.user });
      const failed = checks.checks.find(check => check.status === 'fail');
      if (failed) throw new NativeClientError(failed.message);
      if (!live()) throw unavailable();
      const build = await policy.pickBuild(parent);
      if (!build) return false;
      await ordinary.startDev(build, policy.retry);
      return true;
    }
    const platformResult = await connection.execArgv(['/usr/bin/uname', '-sm'], null);
    const machine = platformResult.stdout.trim();
    const platform = machine === 'Linux x86_64' ? 'linux/amd64' : machine === 'Linux aarch64' ? 'linux/arm64' : undefined;
    if (!live() || platformResult.code !== 0 || platformResult.stderr || !platform) throw unavailable();
    const pins = policy.pins ?? channelOf;
    const candidate = await readNativeHostCatalogue((url, init) => policy.fetch(url, { ...init,
      signal: AbortSignal.any([stop.signal, ...(init.signal ? [init.signal] : [])]),
    }), { channel: policy.channel, platform, clientVersion: desktop.clientVersion }, pins);
    const selectedChannel = candidate?.channel.name;
    if (!candidate || (selectedChannel !== 'rc' && selectedChannel !== 'release') || !live() || !policy.allowInput(connection)) throw unavailable();
    const { ordinary } = nativeUIFlow({ ...input, target, hostKey, ordinaryApproval: { ...approval, channel: pins(selectedChannel) } });
    if (!ordinary) throw unavailable();
    await ordinary.start(candidate);
    return true;
  } finally {
    cancel();
    scope.removeEventListener('abort', cancel);
    contents.removeListener('did-start-navigation', cancel);
    contents.removeListener('destroyed', cancel);
    contents.removeListener('render-process-gone', cancel);
    parent.removeListener('closed', cancel);
    parent.removeListener('hide', cancel);
  }
}
