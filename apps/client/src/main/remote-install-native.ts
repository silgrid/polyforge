import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { NATIVE_MIN_HOST, NativeClientError, NativeRemote, tailnetName } from '../shared/native-remote.ts';
import type { NativeDeps, NativeIntent, NativeRequestAction, NativeRequestTarget, NativeStart } from '../shared/native-remote.ts';
import { isRecord } from '../shared/wire.ts';
import { prepareHostOpRelease } from './hostop-artifact.ts';
import { pollHostOp, resumeHostOp, retiredInstall, startHostOp } from './hostop-transport.ts';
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

export function nativeIntentKey(target: SshTarget, key: SshHostKey): string {
  return createHash('sha256').update(JSON.stringify([target.host, target.port, target.user, key.fingerprint])).digest('hex');
}

export async function nativeUIFlow(input: {
  desktop: NativeDesktop; userData: string; key: string; connection: SshConnection; open: NativeDeps['open'];
}): Promise<NativeRemote> {
  const { desktop, userData, key, connection, open } = input;
  const transport = { exec: connection.execArgv.bind(connection) };
  const dir = join(userData, 'native-operations');
  const path = join(dir, `${key}.json`);
  return new NativeRemote({
    ...transport,
    prepare: (...args) => prepareHostOpRelease({ exec: (argv, stdin) => transport.exec(argv, stdin, 660_000) }, ...args),
    inspectUninstall: () => inspectUninstall(transport),
    verifyUninstall: op => verifyUninstallStart(transport, op),
    request: (...args) => sendLifecycleRequest(transport, ...args),
    start: op => startHostOp(transport, 'linux-root', op),
    poll: async (hostDir, op, recovery) => {
      const inspection = await pollHostOp(transport, hostDir, op, recovery);
      return { ...nativeProgress(inspection, decision => resumeHostOp(transport, 'linux-root', op, decision), op),
        requestTarget: await lifecycleRequestOffer(transport, op, inspection) };
    },
    async readIntent() {
      if (!await privateDirectory(fs, dir, false)) return null;
      const bytes = await readPrivateFile(fs, path, 16 * 1024).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      return bytes ? JSON.parse(bytes.toString('utf8')) as NativeIntent : null;
    },
    async writeIntent(intent) {
      await privateDirectory(fs, dir, true);
      await writePrivateAtomic(fs, path, Buffer.from(JSON.stringify(intent)));
    },
    newId: () => `op_${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '')}Z_${randomBytes(8).toString('hex')}`,
    localTailnet,
    ping: async host => (await tailscale(['ping', '-c', '1', '--timeout', '3s', host]))?.ok,
    version: desktop.version,
    clientVersion: desktop.clientVersion,
    minHost: NATIVE_MIN_HOST,
    open,
  });
}
