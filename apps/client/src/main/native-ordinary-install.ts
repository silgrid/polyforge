import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { compareHostVersions, parseHostVersion, parseReleasePayloadVersion } from '@polyforge/shared';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { NATIVE_MIN_HOST, NativeClientError } from '../shared/native-remote.ts';
import type { NativeProgress } from '../shared/native-remote.ts';
import type { Channel } from './channel.ts';
import { ordinaryDevArchive, prepareHostOpRelease, type HostOpArtifact } from './hostop-artifact.ts';
import { checkHostOpId, isHostOpSource, isHostVersion } from './hostop-paths.ts';
import { inspectOrdinaryInstall, startOrdinaryInstall, verifyRelease, type HostOpRequest, type HostOpTransport } from './hostop-transport.ts';
import { privateDirectory, readPrivateFile, writePrivateAtomic } from './private-file.ts';
import type { NativeHostCandidate } from './native-host-catalogue.ts';
import { approveNativeRootSetup, type PromptNativeSetup, type SetupChannel } from './native-sudo-approval.ts';
import { rootDevSetup, rootFetchSetup, type HeldDevBuild, type RootFetchPlan, type RootSetupSelection } from './root-setup-staging.ts';
import { observeRootSetup, setupUnits } from './native-sudo-reconcile.ts';

export function nativeIntentKey(target: SshTarget, key: SshHostKey): string {
  return createHash('sha256').update(JSON.stringify([target.host, target.port, target.user, key.fingerprint])).digest('hex');
}

type Account = Readonly<{ uid: string; home: string }>;
type InstallOp = Extract<HostOpRequest, { kind: 'install' }>;
type ReleaseFields = Omit<RootSetupSelection, 'version'>;
type Intent = { account: Account; op: InstallOp;
  phase: 'approval-pending' | 'declined' | 'preparing' | 'launch-pending' | 'launched' } &
  ({ signed: ReleaseFields; dev?: never } | { dev: ReleaseFields; signed?: never });
type SetupApproval = Readonly<{
  prompt: PromptNativeSetup; open: SetupChannel; live(): boolean; signal?: AbortSignal;
}>;
export type NativeSetupApproval = SetupApproval & Readonly<{ channel: Channel }>;
type Input = { transport: HostOpTransport; prepareTransport?: HostOpTransport; userData: string; target: SshTarget; hostKey: SshHostKey;
  clientVersion: string; newId(): string; approval?: SetupApproval & Readonly<{ channel?: Channel }>;
  reconciliation?: HostOpTransport & { remembered(): boolean } };

const homeName = /^\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*(?![\s\S])/;
const uidNumber = /^[1-9][0-9]{0,9}(?![\s\S])/;
const layout = ({ home }: Account) => ({ install: `${home}/.local/lib/polyforge`, state: `${home}/.local/state/polyforge/station` });
const firstInstall = `set -eu
[ "$(/usr/bin/id -u)" = "$2" ] && [ "$(/usr/bin/id -ru)" = "$2" ] || exit 1
[ "$(/usr/bin/realpath -e -- "$1")" = "$1" ] && [ -d "$1" ] && [ "$(/usr/bin/stat -c %u -- "$1")" = "$2" ] || exit 1
mode=$(/usr/bin/stat -c %a -- "$1")
[ "$((0$mode & 022))" = 0 ] || exit 1
for path in "$3" "$4"; do
  [ "$(/usr/bin/realpath -m -- "$path")" = "$path" ] && [ ! -e "$path" ] && [ ! -L "$path" ] || exit 1
done
for tool in /usr/bin/python3 /usr/bin/sudo /usr/bin/setsid /usr/bin/nohup; do
  [ -x "$tool" ] || exit 1
done
if [ "$5" = channel ]; then [ -x /usr/bin/curl ]; fi`;

function firstInstallVersion(version: unknown, source: 'channel' | 'dev'): version is string {
  if (!isHostVersion(version)) return false;
  if (source === 'dev') return !!parseHostVersion(version)?.local;
  const kind = parseReleasePayloadVersion(version)?.kind;
  return kind === 'stable' || kind === 'rc';
}

/** Main only. All transports and the live approval policy must refer to the same pinned SSH login. */
export function ordinaryInstallFlow({ transport, prepareTransport = transport, userData, target: where, hostKey: key,
  clientVersion, newId, approval, reconciliation }: Input) {
  const target = Object.freeze({ ...where }), hostKey = Object.freeze({ ...key });
  const dir = join(userData, `native-ordinary-${nativeIntentKey(target, hostKey)}`);
  const path = join(dir, 'intent.json');
  const verify = approval?.channel && rootFetchSetup(approval.channel);
  const remembered = () => reconciliation?.remembered() === true;
  const live = (source: 'channel' | 'dev') => !!approval && !approval.signal?.aborted && approval.live() &&
    (source === 'channel' || remembered());

  async function read(argv: readonly string[], from = transport) {
    const r = await from.exec(argv, null);
    if (r.code !== 0 || r.stderr !== '') throw new NativeClientError('无法核实普通账户首装条件。');
    return r.stdout.replace(/\r?\n$/, '');
  }

  async function identity(from = transport): Promise<Account> {
    const uid = await read(['/usr/bin/id', '-u'], from);
    if (!uidNumber.test(uid) || Number(uid) >= 0xffffffff || !/^[a-z_][a-z0-9_-]{0,31}(?![\s\S])/.test(target.user) || target.user === 'root') {
      throw new NativeClientError('需要已验证的普通 SSH 安装账户。');
    }
    if (await read(['/usr/bin/id', '-ru'], from) !== uid) throw new NativeClientError('SSH 真实和有效 UID 不一致。');
    const fields = (await read(['/usr/bin/getent', 'passwd', uid], from)).split(':');
    const home = fields[5];
    if (fields.length !== 7 || fields[0] !== target.user || fields[2] !== uid || !home || !homeName.test(home) || fields.some(s => /[\x00-\x1f\x7f]/.test(s))) {
      throw new NativeClientError('SSH 账户与主机账户记录不匹配。');
    }
    return { uid, home };
  }

  async function save(intent: Intent) { await writePrivateAtomic(fs, path, Buffer.from(JSON.stringify(intent))); }
  async function load(): Promise<Intent | null | 'unknown'> {
    if (!await privateDirectory(fs, dir, false)) return null;
    const file = await readPrivateFile(fs, path, 16 * 1024).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!file) return 'unknown';
    const entry = JSON.parse(file.toString()) as Intent;
    const invalid = () => new NativeClientError('首装记录无效。');
    if (!entry || !entry.account || typeof entry.account.uid !== 'string' || !uidNumber.test(entry.account.uid) ||
        Number(entry.account.uid) >= 0xffffffff || typeof entry.account.home !== 'string' || !homeName.test(entry.account.home) || !entry.op ||
        entry.op.kind !== 'install' || !isHostOpSource(entry.op.releaseSource) || !firstInstallVersion(entry.op.to, entry.op.releaseSource.type) ||
        entry.op.releaseDir !== `${layout(entry.account).install}/releases/${entry.op.to}` || entry.op.client !== 'desktop' || entry.op.remote !== true ||
        entry.op.port !== undefined) throw invalid();
    const development = entry.op.releaseSource.type === 'dev';
    const fields = development ? entry.dev : entry.signed;
    if ((development ? entry.signed !== undefined : entry.dev !== undefined) || !fields || !parseReleasePayloadVersion(fields.minClient) ||
        (fields.platform !== 'linux/amd64' && fields.platform !== 'linux/arm64')) throw invalid();
    checkHostOpId(entry.op.id);
    return entry;
  }

  const blocked = (reason: string): NativeProgress => ({ status: 'blocked', events: [], reason });
  async function reconcile(account: Account): Promise<NativeProgress> {
    const held = '管理员批准回执不明；不能确认原调用已结束，也不能确认安装就绪。请由管理员独立核对，不会重发。';
    const ssh = (): NativeProgress => blocked(`无法核实原有记忆的 SSH 登录；未采用系统观察。${held}`);
    if (!reconciliation || !reconciliation.remembered()) return ssh();
    const observer: HostOpTransport = { exec: (argv, stdin) => {
      if (!reconciliation.remembered()) throw new Error('original login no longer verified');
      return reconciliation.exec(argv, stdin);
    } };
    const same = async () => {
      const current = await identity(observer).catch(() => undefined);
      return current?.uid === account.uid && current.home === account.home;
    };
    const changed = () => reconciliation.remembered() ? blocked(`无法确认原安装账户；未采用系统观察。${held}`) : ssh();
    if (!await same()) return changed();
    const report = await observeRootSetup(observer, { uid: account.uid, name: target.user });
    if (!await same()) return changed();
    if (!reconciliation.remembered()) return ssh();
    return blocked(`${report}${held}`);
  }

  const unavailable = () => new NativeClientError('尚无受信的管理员批准通道；未启动首装。');
  async function startInstall(type: 'channel' | 'dev', select: (login: RootFetchPlan['login']) => {
    setup: RootFetchPlan; source: HostOpArtifact['source'];
  }, retry = false): Promise<void> {
    if (!approval || !live(type)) throw unavailable();
    const previous = await load();
    if (previous && (!retry || previous === 'unknown' || !previous.dev ||
        !['approval-pending', 'declined'].includes(previous.phase))) {
      throw new NativeClientError('已有首装记录，请查看进度。');
    }
    if (retry && !previous) throw new NativeClientError('没有可以重试的首装批准。');
    const account = await identity();
    const { setup, source } = select({ ...account, name: target.user });
    const { selection: { version, platform, minClient }, sha256 } = setup;
    if (previous && (previous.account.uid !== account.uid || previous.account.home !== account.home ||
        previous.op.to !== version || previous.op.releaseSource.sha256 !== sha256 || previous.dev?.platform !== platform ||
        previous.dev.minClient !== minClient)) throw new NativeClientError('请使用原安装账户和原开发包重试。');
    if (!firstInstallVersion(version, type)) throw new NativeClientError('无效的首装制品版本。');
    if (compareHostVersions(version, NATIVE_MIN_HOST) < 0) throw new NativeClientError('选定制品早于客户端支持的原生版本。');
    const { install, state } = layout(account);
    const machine = await read(['/usr/bin/uname', '-sm']);
    if (machine !== (platform === 'linux/amd64' ? 'Linux x86_64' : 'Linux aarch64')) throw new NativeClientError('SSH 主机平台与选定制品不符。');
    for (const unit of setupUnits) {
      const result = await transport.exec(['/usr/bin/systemctl', 'show', previous ? '--property=LoadState,User' : '--property=LoadState', '--', unit], null);
      const properties = result.stdout.trim().split('\n').sort().join('\n');
      const absent = properties === 'LoadState=not-found' || previous && properties === 'LoadState=not-found\nUser=';
      const sameUnit = previous && result.code === 0 && properties === `LoadState=loaded\nUser=${target.user}`;
      if ((result.code !== 0 && result.code !== 1) || result.stderr || (!absent && !sameUnit)) {
        throw new NativeClientError('主机已有或无法确认服务单元；此入口只支持首次安装。');
      }
    }
    const killUser = await read(['/usr/bin/busctl', 'get-property', 'org.freedesktop.login1', '/org/freedesktop/login1',
      'org.freedesktop.login1.Manager', 'KillUserProcesses']);
    if (killUser !== 'b false') throw new NativeClientError('不能确认 SSH 退出后保留普通账户进程。');
    await read(['/bin/sh', '-c', firstInstall, 'ordinary-first-install', account.home, account.uid, install, state, type]);
    const id = previous?.op.id ?? newId();
    checkHostOpId(id);
    const op: InstallOp = { id, kind: 'install', to: version, releaseDir: `${install}/releases/${version}`, remote: true,
      client: 'desktop', releaseSource: { type, sha256 } };
    // An exclusive claim survives a lost reply and serializes even separate desktop processes.
    if (!previous) await fs.mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') throw new NativeClientError('已有首装记录，请核对进度，不会自动重发。');
      throw error;
    });
    const fields = { platform, minClient };
    const intent = { account, op, ...(type === 'dev' ? { dev: fields } : { signed: fields }) };
    await save({ ...intent, phase: 'approval-pending' });
    const parent = await fs.open(userData, 'r');
    try { await parent.sync(); } finally { await parent.close(); }

    const outcome = await approveNativeRootSetup({ target, hostKey, setup }, () => live(type), request => approval.prompt(request), async (...args) => {
      const fresh = await identity();
      if (args[3].aborted || fresh.uid !== account.uid || fresh.home !== account.home || !live(type)) throw new Error('install identity changed');
      return approval.open(...args);
    }, undefined, approval.signal);
    if (outcome === 'declined') {
      await save({ ...intent, phase: 'declined' });
      throw new NativeClientError('管理员未批准；没有准备制品或启动安装。');
    }
    if (outcome !== 'completed') throw new NativeClientError(type === 'dev' ?
      '管理员操作结果不明或执行失败。请检查输入并选择同一开发包重试；不会自动重发。' :
      '管理员操作结果不明；不会自动重发或启动安装。');
    await save({ ...intent, phase: 'preparing' });
    const ensureAccount = async () => {
      const fresh = await identity();
      if (fresh.uid !== account.uid || fresh.home !== account.home || !live(type)) throw new NativeClientError('安装账户或会话已变更；没有启动安装。');
    };
    await ensureAccount();
    const installed = await prepareHostOpRelease(prepareTransport, `${install}/releases`,
      { version, platform, sha256, source }, { minClient, ...account });
    if (installed !== op.releaseDir) throw new NativeClientError('制品路径与所选版本不符。');
    await ensureAccount();
    await save({ ...intent, phase: 'launch-pending' });
    if (!live(type)) throw new NativeClientError('安装会话已关闭；没有启动安装。');
    try { await startOrdinaryInstall(transport, op, account.uid, fields, () => live(type)); }
    catch { throw new NativeClientError('未确认启动；请仅查看进度，客户端不会自动重发。'); }
    await save({ ...intent, phase: 'launched' });
  }

  return {
    async start(input: NativeHostCandidate): Promise<void> {
      if (!verify || !live('channel')) throw unavailable();
      const candidate = { ...input, channel: { ...input.channel }, selection: { ...input.selection }, envelope: Buffer.from(input.envelope) };
      return startInstall('channel', login => ({ setup: verify(candidate, login, clientVersion), source: { type: 'channel', url: candidate.url } }));
    },
    async account() {
      if (!remembered()) throw unavailable();
      return identity();
    },
    async installed() {
      const intent = await load();
      if (!intent || intent === 'unknown' || (await this.poll())?.status !== 'committed') {
        throw new NativeClientError('请等待普通账户安装完成。');
      }
      return { hostDir: `${layout(intent.account).state}/host`, version: intent.op.to };
    },
    async startDev(build: HeldDevBuild, retry = false): Promise<void> {
      return startInstall('dev', login => {
        const setup = rootDevSetup(build, login, clientVersion);
        const { version, platform } = setup.selection;
        return { setup, source: { type: 'dev', path: ordinaryDevArchive(login.home, version, platform) } };
      }, retry);
    },
    async poll(): Promise<NativeProgress | null> {
      const entry = await load();
      if (!entry) return null;
      if (entry === 'unknown') return blocked('首装记录不完整；请由管理员核对，不会重发。');
      if (entry.dev && (entry.phase === 'approval-pending' || entry.phase === 'declined') && remembered()) {
        return { ...blocked(entry.phase === 'declined' ? '管理员未批准。' : '管理员操作失败或未收到回执。'), retrySetup: true };
      }
      if (entry.phase === 'approval-pending') return reconcile(entry.account);
      if (entry.phase === 'declined') return blocked('批准取消或确认未派发，尚未启动安装；原记录保留，不会重发。');
      if (entry.phase === 'preparing') return blocked('系统设置已确认；尚未确认普通账户安装启动，不表示主机就绪，不会重发。');
      if (entry.phase !== 'launch-pending' && entry.phase !== 'launched') return blocked('首装阶段不明；请由管理员核对，不会重发。');
      const { op } = entry;
      const checkPin = op.releaseSource.type === 'dev';
      const lost = () => blocked('无法核实原有记忆的 SSH 登录；未采用操作记录。');
      if (checkPin && !remembered()) return lost();
      const observer: HostOpTransport = checkPin ? { exec: (argv, stdin) => {
        if (!reconciliation?.remembered()) throw new Error('original login no longer verified');
        return reconciliation.exec(argv, stdin);
      } } : transport;
      const sameAccount = async () => {
        const current = await identity(observer).catch(() => undefined);
        return current?.uid === entry.account.uid && current.home === entry.account.home;
      };
      const changed = () => checkPin && !remembered() ? lost() : blocked('安装账户已变更；未采用操作记录。');
      if (!await sameAccount()) return changed();
      try { await verifyRelease(observer, 'linux-user', op.releaseDir, op.to, op.releaseSource, entry.dev ?? entry.signed); }
      catch { return blocked('无法确认已安装制品的来源；未采用操作记录。'); }
      const inspection = await inspectOrdinaryInstall(observer, `${layout(entry.account).state}/host`, op).catch(error => {
        if (checkPin && !remembered()) return;
        throw error;
      });
      if (!inspection) return lost();
      if (checkPin && (!await sameAccount() || !remembered())) return changed();
      const events = inspection.events.slice(-40).map(({ step, ev, code }) => ({
        step: step.slice(0, 100), ev, ...(code && /^[a-z0-9-]{1,100}(?![\s\S])/.test(code) && { code }),
      }));
      switch (inspection.status) {
        case 'terminal': return { status: inspection.event.ev, events };
        case 'running': case 'waiting': return { status: inspection.status, events };
        default: return { status: 'blocked', events: [], reason: '无法确认匹配的运行进度；不会自动重发。' };
      }
    },
  };
}
