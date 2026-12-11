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
import { verifiedRootSetup, type RootSetupSelection } from './root-setup-staging.ts';

export function nativeIntentKey(target: SshTarget, key: SshHostKey): string {
  return createHash('sha256').update(JSON.stringify([target.host, target.port, target.user, key.fingerprint])).digest('hex');
}

type Account = Readonly<{ uid: string; home: string }>;
type InstallOp = Extract<HostOpRequest, { kind: 'install' }>;
type Intent = { account: Account; op: InstallOp; signed: Omit<RootSetupSelection, 'version'>;
  phase: 'approval-pending' | 'declined' | 'preparing' | 'launch-pending' | 'launched' };
export type OrdinaryApproval = 'completed' | 'declined' | 'unknown';

// Main only. The provider must bind the pinned SSH identity and exact argv to one system approval, and stream only archive bytes on stdin.
export type ApproveNativeRootSetup = (request: Readonly<{
  target: Readonly<SshTarget>; hostKey: Readonly<SshHostKey>; uid: string; argv: readonly string[]; archive: Uint8Array;
}>) => Promise<OrdinaryApproval>;

type PackageInput = Readonly<{ selection: RootSetupSelection; envelope: Uint8Array; archive: Uint8Array; url: string }>;
type Input = { transport: HostOpTransport; prepareTransport?: HostOpTransport; userData: string; target: SshTarget; hostKey: SshHostKey; channel?: Channel;
  clientVersion: string; newId(): string; approveRootSetup?: ApproveNativeRootSetup };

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
for tool in /usr/bin/python3 /usr/bin/sudo /usr/bin/setsid /usr/bin/nohup; do
  [ -x "$tool" ] || exit 1
done`;

/** Only construct with the desktop's verified SSH login, pinned channel and a dedicated approval provider (if available). */
export function ordinaryInstallFlow({ transport, prepareTransport = transport, userData, target: where, hostKey: key, channel, clientVersion, newId, approveRootSetup }: Input) {
  const target = Object.freeze({ ...where }), hostKey = Object.freeze({ ...key });
  const dir = join(userData, `native-ordinary-${nativeIntentKey(target, hostKey)}`);
  const path = join(dir, 'intent.json');
  const verify = channel && approveRootSetup ? verifiedRootSetup(channel) : undefined;
  const channelOrigin = channel?.origin;

  async function read(argv: readonly string[]) {
    const r = await transport.exec(argv, null);
    if (r.code !== 0 || r.stderr !== '') throw new NativeClientError('无法核实普通账户首装条件。');
    return r.stdout.replace(/\r?\n$/, '');
  }

  async function identity(): Promise<Account> {
    const uid = await read(['/usr/bin/id', '-u']);
    if (!uidNumber.test(uid) || Number(uid) >= 0xffffffff || !/^[a-z_][a-z0-9_-]{0,31}(?![\s\S])/.test(target.user) || target.user === 'root') {
      throw new NativeClientError('需要已验证的普通 SSH 安装账户。');
    }
    if (await read(['/usr/bin/id', '-ru']) !== uid) throw new NativeClientError('SSH 真实和有效 UID 不一致。');
    const fields = (await read(['/usr/bin/getent', 'passwd', uid])).split(':');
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

  return {
    async start(input: PackageInput): Promise<void> {
      if (!approveRootSetup || !verify) throw new NativeClientError('尚无独立的系统管理员批准通道或受信频道；未启动首装。');
      if (await privateDirectory(fs, dir, false)) throw new NativeClientError('已有首装记录，请核对进度，不会自动重发。');
      const selection = { ...input.selection }, { version, platform, minClient } = selection;
      const { argv, sha256 } = verify({ selection, envelope: input.envelope, account: target.user, clientVersion, remote: true });
      if (compareReleaseVersions(version, NATIVE_MIN_HOST) < 0) throw new NativeClientError('选定制品早于客户端支持的原生版本。');
      const url = new URL(input.url);
      const filename = `polyforge-host-${version}-${platform.replace('/', '-')}.tar`;
      if (url.protocol !== 'https:' || url.origin !== channelOrigin || url.username || url.password || url.search || url.hash ||
          !url.pathname.endsWith(`/${filename}`)) throw new NativeClientError('原生制品地址不属于受信频道。');
      if (!input.archive.byteLength || input.archive.byteLength > 512 * 1024 * 1024) throw new NativeClientError('原生制品大小无效。');
      const archive = Buffer.from(input.archive);
      if (createHash('sha256').update(archive).digest('hex') !== sha256) throw new NativeClientError('原生制品摘要与签名不符。');

      const account = await identity();
      const { install, state } = layout(account);
      const machine = await read(['/usr/bin/uname', '-sm']);
      if (machine !== (platform === 'linux/amd64' ? 'Linux x86_64' : 'Linux aarch64')) throw new NativeClientError('SSH 主机平台与选定制品不符。');
      for (const unit of ['polyforge-aihub.service', 'polyforge-station.service']) {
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

      const approval = await Promise.resolve().then(() => approveRootSetup(Object.freeze({ target, hostKey, uid: account.uid, argv, archive })))
        .catch(() => 'unknown');
      if (approval === 'declined') {
        await save({ ...intent, phase: 'declined' });
        throw new NativeClientError('管理员未批准；没有准备制品或启动安装。');
      }
      if (approval !== 'completed') throw new NativeClientError('管理员操作结果不明；不会自动重发或启动安装。');
      await save({ ...intent, phase: 'preparing' });
      const fresh = await identity();
      if (fresh.uid !== account.uid || fresh.home !== account.home) throw new NativeClientError('安装账户已变更；没有启动安装。');
      const installed = await prepareHostOpRelease(prepareTransport, `${install}/releases`,
        { version, platform, sha256, source: { type: 'channel', url: url.href } }, { minClient });
      if (installed !== op.releaseDir) throw new NativeClientError('制品路径与所选版本不符。');
      const launchAccount = await identity();
      if (launchAccount.uid !== account.uid || launchAccount.home !== account.home) throw new NativeClientError('安装账户已变更；没有启动安装。');
      await save({ ...intent, phase: 'launch-pending' });
      try { await startOrdinaryInstall(transport, op, account.uid, intent.signed); }
      catch { throw new NativeClientError('未确认启动；请仅查看进度，客户端不会自动重发。'); }
      await save({ ...intent, phase: 'launched' });
    },
    async poll(): Promise<NativeProgress | null> {
      const entry = await load();
      if (!entry) return null;
      if (entry === 'unknown' || (entry.phase !== 'launch-pending' && entry.phase !== 'launched')) {
        return { status: 'blocked' as const, events: [], reason: '首装未确认启动；请由管理员核对，不会自动重发。' };
      }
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
