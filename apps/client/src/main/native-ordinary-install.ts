import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { compareReleaseVersions } from '@polyforge/shared';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { NATIVE_MIN_HOST, NativeClientError } from '../shared/native-remote.ts';
import type { NativeProgress } from '../shared/native-remote.ts';
import type { Channel } from './channel.ts';
import { prepareHostOpRelease } from './hostop-artifact.ts';
import { checkHostOpId, isHostOpSource, isHostVersion } from './hostop-paths.ts';
import { inspectOrdinaryInstall, startOrdinaryInstall, verifyRelease, type HostOpRequest, type HostOpTransport } from './hostop-transport.ts';
import { privateDirectory, readPrivateFile, writePrivateAtomic } from './private-file.ts';
import type { NativeHostCandidate } from './native-host-catalogue.ts';
import { approveNativeRootSetup, type PromptNativeSetup, type SetupChannel } from './native-sudo-approval.ts';
import { rootFetchSetup, type RootSetupSelection } from './root-setup-staging.ts';
import { observeRootSetup, setupUnits } from './native-sudo-reconcile.ts';

export function nativeIntentKey(target: SshTarget, key: SshHostKey): string {
  return createHash('sha256').update(JSON.stringify([target.host, target.port, target.user, key.fingerprint])).digest('hex');
}

type Account = Readonly<{ uid: string; home: string }>;
type InstallOp = Extract<HostOpRequest, { kind: 'install' }>;
type Intent = { account: Account; op: InstallOp; signed: Omit<RootSetupSelection, 'version'>;
  phase: 'approval-pending' | 'declined' | 'preparing' | 'launch-pending' | 'launched' };
export type NativeSetupApproval = Readonly<{
  channel: Channel; prompt: PromptNativeSetup; open: SetupChannel; live(): boolean; signal?: AbortSignal;
}>;
type Input = { transport: HostOpTransport; prepareTransport?: HostOpTransport; userData: string; target: SshTarget; hostKey: SshHostKey;
  clientVersion: string; newId(): string; approval?: NativeSetupApproval;
  reconciliation?: HostOpTransport & { remembered(): boolean } };

const homeName = /^\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*(?![\s\S])/;
const uidNumber = /^[1-9][0-9]{0,9}(?![\s\S])/;
const layout = ({ home }: Account) => ({ install: `${home}/.local/lib/polyforge`, state: `${home}/.local/state/polyforge/station` });
const firstInstall = `set -eu
[ "$(/usr/bin/realpath -e -- "$1")" = "$1" ] && [ -d "$1" ] && [ "$(/usr/bin/stat -c %u -- "$1")" = "$2" ] || exit 1
mode=$(/usr/bin/stat -c %a -- "$1")
[ "$((0$mode & 022))" = 0 ] || exit 1
for path in "$3" "$4"; do
  [ "$(/usr/bin/realpath -m -- "$path")" = "$path" ] && [ ! -e "$path" ] && [ ! -L "$path" ] || exit 1
done
for tool in /usr/bin/python3 /usr/bin/curl /usr/bin/sudo /usr/bin/setsid /usr/bin/nohup; do
  [ -x "$tool" ] || exit 1
done`;

/** Main only. Work is scoped to one already pinned SSH login. */
export function ordinaryInstallFlow({ transport, prepareTransport = transport, userData, target: where, hostKey: key,
  clientVersion, newId, approval, reconciliation }: Input) {
  const target = Object.freeze({ ...where }), hostKey = Object.freeze({ ...key });
  const dir = join(userData, `native-ordinary-${nativeIntentKey(target, hostKey)}`);
  const path = join(dir, 'intent.json');
  const verify = approval && rootFetchSetup(approval.channel);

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
    if (!entry || !entry.account || !uidNumber.test(entry.account.uid) || !homeName.test(entry.account.home) || !entry.op ||
        !isHostVersion(entry.op.to) || entry.op.kind !== 'install' || !isHostOpSource(entry.op.releaseSource) || entry.op.releaseSource.type !== 'channel' ||
        entry.op.releaseDir !== `${layout(entry.account).install}/releases/${entry.op.to}` || entry.op.client !== 'desktop' || entry.op.remote !== true ||
        entry.op.port !== undefined || !entry.signed || !isHostVersion(entry.signed.minClient) ||
        (entry.signed.platform !== 'linux/amd64' && entry.signed.platform !== 'linux/arm64')) throw new NativeClientError('首装记录无效。');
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

  return {
    async start(input: NativeHostCandidate): Promise<void> {
      if (!approval || !verify || !approval.live()) throw new NativeClientError('尚无受信的管理员批准通道；未启动首装。');
      const candidate = { ...input, channel: { ...input.channel }, selection: { ...input.selection }, envelope: Buffer.from(input.envelope) };
      if (await privateDirectory(fs, dir, false)) throw new NativeClientError('已有首装记录，请核对进度，不会自动重发。');
      const account = await identity();
      const setup = verify(candidate, { ...account, name: target.user }, clientVersion);
      const { selection: { version, platform, minClient }, sha256 } = setup;
      if (compareReleaseVersions(version, NATIVE_MIN_HOST) < 0) throw new NativeClientError('选定制品早于客户端支持的原生版本。');
      const { install, state } = layout(account);
      const machine = await read(['/usr/bin/uname', '-sm']);
      if (machine !== (platform === 'linux/amd64' ? 'Linux x86_64' : 'Linux aarch64')) throw new NativeClientError('SSH 主机平台与选定制品不符。');
      for (const unit of setupUnits) {
        const result = await transport.exec(['/usr/bin/systemctl', 'show', '--property=LoadState', '--', unit], null);
        if ((result.code !== 0 && result.code !== 1) || result.stderr || result.stdout.trim() !== 'LoadState=not-found') {
          throw new NativeClientError('主机已有或无法确认服务单元；此入口只支持首次安装。');
        }
      }
      const killUser = await read(['/usr/bin/busctl', 'get-property', 'org.freedesktop.login1', '/org/freedesktop/login1',
        'org.freedesktop.login1.Manager', 'KillUserProcesses']);
      if (killUser !== 'b false') throw new NativeClientError('不能确认 SSH 退出后保留普通账户进程。');
      await read(['/bin/sh', '-c', firstInstall, 'ordinary-first-install', account.home, account.uid, install, state]);
      const id = newId();
      checkHostOpId(id);
      const op: InstallOp = { id, kind: 'install', to: version, releaseDir: `${install}/releases/${version}`, remote: true,
        client: 'desktop', releaseSource: { type: 'channel', sha256 } };
      // An exclusive claim survives a lost reply and serializes even separate desktop processes.
      await fs.mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') throw new NativeClientError('已有首装记录，请核对进度，不会自动重发。');
        throw error;
      });
      const intent = { account, op, signed: { platform, minClient } };
      await save({ ...intent, phase: 'approval-pending' });
      const parent = await fs.open(userData, 'r');
      try { await parent.sync(); } finally { await parent.close(); }

      const outcome = await approveNativeRootSetup({ target, hostKey, setup }, () => approval.live(), request => approval.prompt(request), async (...args) => {
        const fresh = await identity();
        if (args[3].aborted || fresh.uid !== account.uid || fresh.home !== account.home || !approval.live()) throw new Error('install identity changed');
        return approval.open(...args);
      }, undefined, approval.signal);
      if (outcome === 'declined') {
        await save({ ...intent, phase: 'declined' });
        throw new NativeClientError('管理员未批准；没有准备制品或启动安装。');
      }
      if (outcome !== 'completed') throw new NativeClientError('管理员操作结果不明；不会自动重发或启动安装。');
      await save({ ...intent, phase: 'preparing' });
      const fresh = await identity();
      if (fresh.uid !== account.uid || fresh.home !== account.home || !approval.live()) throw new NativeClientError('安装账户或会话已变更；没有启动安装。');
      const installed = await prepareHostOpRelease(prepareTransport, `${install}/releases`,
        { version, platform, sha256, source: { type: 'channel', url: candidate.url } }, { minClient });
      if (installed !== op.releaseDir) throw new NativeClientError('制品路径与所选版本不符。');
      const launchAccount = await identity();
      if (launchAccount.uid !== account.uid || launchAccount.home !== account.home || !approval.live()) throw new NativeClientError('安装账户或会话已变更；没有启动安装。');
      await save({ ...intent, phase: 'launch-pending' });
      if (!approval.live()) throw new NativeClientError('安装会话已关闭；没有启动安装。');
      try { await startOrdinaryInstall(transport, op, account.uid, intent.signed); }
      catch { throw new NativeClientError('未确认启动；请仅查看进度，客户端不会自动重发。'); }
      await save({ ...intent, phase: 'launched' });
    },
    async poll(): Promise<NativeProgress | null> {
      const entry = await load();
      if (!entry) return null;
      if (entry === 'unknown') return blocked('首装记录不完整；请由管理员核对，不会重发。');
      if (entry.phase === 'approval-pending') return reconcile(entry.account);
      if (entry.phase === 'declined') return blocked('批准取消或确认未派发，尚未启动安装；原记录保留，不会重发。');
      if (entry.phase === 'preparing') return blocked('系统设置已确认；尚未确认普通账户安装启动，不表示主机就绪，不会重发。');
      if (entry.phase !== 'launch-pending' && entry.phase !== 'launched') return blocked('首装阶段不明；请由管理员核对，不会重发。');
      const current = await identity();
      if (current.uid !== entry.account.uid || current.home !== entry.account.home) {
        return { status: 'blocked' as const, events: [], reason: '安装账户已变更；未读取进度。' };
      }
      const { op, signed } = entry;
      try { await verifyRelease(transport, 'linux-user', op.releaseDir, op.to, op.releaseSource, signed); }
      catch { return { status: 'blocked', events: [], reason: '无法确认已安装制品的来源；未采用操作记录。' }; }
      const inspection = await inspectOrdinaryInstall(transport, `${layout(current).state}/host`, op);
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
