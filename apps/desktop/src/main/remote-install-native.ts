import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { deletedReason, NATIVE_MIN_HOST, NativeClientError, NativeRemote } from '../shared/native-remote.ts';
import type { NativeAihubKind, NativeDeps, NativeIntent, NativeRequestAction, NativeRequestTarget, NativeStart, OrdinaryNativeAccount } from '../shared/native-remote.ts';
import { isRecord } from '@polyforge/contract';
import { prepareHostOpRelease } from './hostop-artifact.ts';
import { nativeIntentKey, rootSetupArgv, runSudo, uninstallProgram } from './native-ordinary-install.ts';
import type { NativeHostCandidate, NativeHostSelection } from './native-host-catalogue.ts';
import { pollHostOp, resumeHostOp, startHostOp } from './hostop-transport.ts';
import type { HostOpInspection, HostOpRequest, HostOpResume } from './hostop-transport.ts';
import { lifecycleRequestOffer, sendLifecycleRequest } from './remote-install-lifecycle.ts';
import { privateDirectory, readPrivateFile, writePrivateAtomic } from './private-file.ts';
import type { SshConnection } from './ssh-session.ts';

const blocked = {
  busy: '主机有另一项操作正在进行。', 'pid-unknown': '无法确认主机操作进程；没有重跑。',
  'retry-limit': '同一步骤连续中断，已停止自动重跑。',
} as const;

/** What an install's failure codes tell the user; the rest shows the step list alone. */
const failureText: Record<string, string> = {
  'hostop-tailscale-login-timeout': '登录超时未完成；重新点击安装可继续。',
  'hostop-tailscale-login-failed': 'auth key 无效或已被使用；请换一个 key 或改用登录链接。',
  'hostop-tailscale-not-ready': '节点已登录但 tailnet 未开启 MagicDNS；请在 Tailscale 后台开启后重试。',
  'hostop-tailscale-https-unavailable': 'tailnet 未开启 HTTPS 证书；请在 Tailscale 后台 DNS 页开启后重试。',
  'hostop-aihub-port-invalid': 'AIHub 端口与页面/预览端口冲突或已变更；请重新检查。',
};

export function nativeProgress(inspection: HostOpInspection, resume: (decision: Pick<HostOpResume, 'state'>) => Promise<void>,
  op?: HostOpRequest): Awaited<ReturnType<NativeDeps['poll']>> {
  const { status, events } = inspection;
  switch (status) {
    case 'terminal': {
      const { ev, code } = inspection.event;
      if (op?.kind !== 'uninstall') {
        const reason = ev === 'failed' ? failureText[code ?? ''] : undefined;
        return { status: ev, ...(reason !== undefined && { reason }), events };
      }
      const reason = ev === 'committed' ? op.deleteData ? deletedReason : '已卸载；数据、工作空间和主机列表条目保留。' :
        ev === 'rolled-back' && code === 'cancelled' ? '卸载已取消，主机保留。' : '卸载失败；主机列表条目未移除，请查看步骤与诊断。';
      return { status: ev, reason, events };
    }
    case 'running': case 'waiting': case 'stuck': return { status, events };
    case 'resume': return { status: 'running', events, resume: { run: () => resume(inspection), recovery: inspection.recovery } };
    case 'needs-sudo': return { status: 'waiting', events, needsSudo: true, reason: '服务已停止；请输入 sudo 密码以删除系统服务，然后继续卸载。',
      afterSudo: () => resume(inspection) };
    case 'busy': case 'pid-unknown': case 'retry-limit':
      return { status: 'blocked', reason: blocked[status], events };
    default: throw new NativeClientError('客户端无法识别主机操作状态；未尝试重跑。');
  }
}

export type NativeDesktop = {
  clientVersion: string;
  version(origin: string): Promise<unknown>;
  /** The desktop's own embedded node's tailnet name, when it is up in one; the install flow's same-tailnet check. */
  localTailnet(): Promise<string | undefined>;
  /** Whether the installed host's page host answers through the embedded node. */
  ping(host: string): Promise<boolean | undefined>;
  /** The desktop's own embedded-node login, before an installed host's page is opened; false when it did not come up. */
  localLogin?(): Promise<boolean>;
  confirm(target: SshTarget, input: NativeStart | { kind: 'uninstall'; version: string; deleteData?: true } |
    { kind: NativeAihubKind; version: string; snapshot?: string }): Promise<boolean>;
  confirmRequest(target: SshTarget, request: NativeRequestAction, operation: NativeRequestTarget): Promise<boolean>;
  /** The signed channel catalogue of the client's update channel (native-host-catalogue.ts). */
  catalogue(platform: NativeHostSelection['platform']): Promise<NativeHostCandidate | null>;
};

type DesktopLogin = { desktop: NativeDesktop; userData: string; target: SshTarget; hostKey: SshHostKey;
  connection: SshConnection; open: NativeDeps['open']; password?: string };

async function ordinaryAccount(connection: SshConnection, user: string): Promise<OrdinaryNativeAccount> {
  const r = await connection.execArgv(['getent', 'passwd', user], null);
  const fields = r.stdout.trimEnd().split(':');
  if (r.code !== 0 || fields.length !== 7 || fields[0] !== user || !/^\d+$/.test(fields[2]!) || !/^\/[^\n]*[^/]$/.test(fields[5]!)) {
    throw new NativeClientError('无法读取 SSH 账户的主目录。');
  }
  return { user, uid: fields[2]!, home: fields[5]! };
}

/** One desktop action on its SSH session; an ordinary account's password, if given, serves only this action's sudo. */
export async function nativeUIFlow(input: DesktopLogin) {
  const { desktop, userData, target, hostKey, connection, open, password } = input;
  const transport = { exec: connection.execArgv.bind(connection) };
  const long = { exec: (argv: readonly string[], stdin: string | null) => transport.exec(argv, stdin, 660_000) };
  const account = target.user === 'root' ? undefined : await ordinaryAccount(connection, target.user);
  const mode = account ? 'linux-user' : 'linux-root';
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
    prepare: (dir, artifact) => prepareHostOpRelease(long, dir, artifact),
    async catalogue(platform) {
      const found = await desktop.catalogue(platform);
      return found && { version: found.selection.version, sha256: found.sha256, url: found.url, channel: found.channel.name === 'release' ? 'release' : 'rc' };
    },
    request: (op, shown, action) => sendLifecycleRequest(transport, op, shown, action),
    start: op => startHostOp(transport, mode, op),
    poll: async (hostDir, op, recovery) => {
      const inspection = await pollHostOp(transport, hostDir, op, recovery);
      return { ...nativeProgress(inspection, decision => resumeHostOp(transport, mode, decision, hostDir), op),
        requestTarget: lifecycleRequestOffer(op, inspection) };
    },
    ...(account && {
      setup: (archive: string, sha256: string) => runSudo(transport, rootSetupArgv(archive, sha256, account.user), password),
      removeSystem: () => runSudo(transport, uninstallProgram, password),
    }),
    readIntent,
    writeIntent,
    newId,
    localTailnet: desktop.localTailnet,
    ping: desktop.ping,
    ...(desktop.localLogin && { localLogin: desktop.localLogin }),
    version: desktop.version,
    clientVersion: desktop.clientVersion,
    minHost: NATIVE_MIN_HOST,
    open,
  };
  return { remote: new NativeRemote(deps, account) };
}
