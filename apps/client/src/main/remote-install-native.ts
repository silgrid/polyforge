import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { NATIVE_MIN_HOST, NativeClientError, NativeRemote, tailnetName } from '../shared/native-remote.ts';
import type { NativeDeps, NativeIntent, NativeOp, NativeProgress, NativeRecovery, NativeStart } from '../shared/native-remote.ts';
import { isRecord } from '../shared/wire.ts';
import { privateDirectory, readPrivateFile, writePrivateAtomic } from './private-file.ts';
import type { SshConnection } from './ssh-session.ts';

type Transport = Pick<NativeDeps, 'exec'>;
type Event = NativeProgress['events'][number];
type Inspection = { events: Event[] } & (
  { status: 'terminal'; event: { ev: 'committed' | 'rolled-back' | 'failed' } } |
  { status: 'resume'; recovery: NativeRecovery } |
  { status: 'waiting' | 'running' | 'stuck' | 'busy' | 'pid-unknown' | 'command-mismatch' | 'retry-limit' }
);
export type NativeTransportModules = {
  prepareHostOpRelease(transport: Transport, ...args: Parameters<NativeDeps['prepare']>): ReturnType<NativeDeps['prepare']>;
  startHostOp(transport: Transport, mode: 'linux-root', op: NativeOp): Promise<void>;
  pollHostOp(transport: Transport, hostDir: string, op: NativeOp, recovery?: NativeRecovery): Promise<Inspection>;
  resumeHostOp(transport: Transport, mode: 'linux-root', op: NativeOp, decision: unknown): Promise<void>;
};

const blocked = {
  busy: '主机有另一项操作正在进行。', 'pid-unknown': '无法确认主机操作进程；没有重跑。',
  'command-mismatch': '操作记录和已确认的命令不符；没有重跑。', 'retry-limit': '同一步骤连续中断，已停止自动重跑。',
} as const;

export function nativeProgress(inspection: Inspection): Awaited<ReturnType<NativeDeps['poll']>> {
  const { status, events } = inspection;
  switch (status) {
    case 'terminal': return { status: inspection.event.ev, events };
    case 'running': case 'waiting': case 'stuck': return { status, events };
    case 'resume': return { status: 'running', events, resume: { decision: inspection, recovery: inspection.recovery } };
    case 'busy': case 'pid-unknown': case 'command-mismatch': case 'retry-limit':
      return { status: 'blocked', reason: blocked[status], events };
    default: throw new NativeClientError('客户端无法识别主机操作状态；未尝试重跑。');
  }
}

// A build without the native transport does not advertise native operations.
function discoverTransport() {
  try { return import.meta.glob<Partial<NativeTransportModules>>('./hostop-{artifact,transport}.ts'); }
  catch (error) { if (typeof import.meta.glob === 'function') throw error; }
}
const transportFiles = discoverTransport();
export async function nativeTransportModules(): Promise<NativeTransportModules | undefined> {
  const artifact = await transportFiles?.['./hostop-artifact.ts']?.();
  const transport = await transportFiles?.['./hostop-transport.ts']?.();
  if (typeof artifact?.prepareHostOpRelease !== 'function' || typeof transport?.startHostOp !== 'function' ||
      typeof transport.pollHostOp !== 'function' || typeof transport.resumeHostOp !== 'function') return;
  return {
    prepareHostOpRelease: artifact.prepareHostOpRelease, startHostOp: transport.startHostOp,
    pollHostOp: transport.pollHostOp, resumeHostOp: transport.resumeHostOp,
  };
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
  confirm(target: SshTarget, input: NativeStart): Promise<boolean>;
  modules?(): Promise<NativeTransportModules | undefined>;
};

export function nativeIntentKey(target: SshTarget, key: SshHostKey): string {
  return createHash('sha256').update(JSON.stringify([target.host, target.port, target.user, key.fingerprint])).digest('hex');
}

export async function nativeUIFlow(input: {
  desktop: NativeDesktop; userData: string; key: string; connection: SshConnection; open: NativeDeps['open'];
}): Promise<NativeRemote> {
  const { desktop, userData, key, connection, open } = input;
  const modules = await (desktop.modules ?? nativeTransportModules)();
  const execArgv = (connection as SshConnection & { execArgv?: (...args: [...Parameters<NativeDeps['exec']>, number?]) => ReturnType<NativeDeps['exec']> }).execArgv;
  if (!modules || typeof execArgv !== 'function') throw new NativeClientError('此客户端未包含 Linux 原生主机传输。');
  const transport = { exec: execArgv.bind(connection) };
  const dir = join(userData, 'native-operations');
  const path = join(dir, `${key}.json`);
  return new NativeRemote({
    ...transport,
    prepare: (...args) => modules.prepareHostOpRelease({ exec: (argv, stdin) => transport.exec(argv, stdin, 180_000) }, ...args),
    start: op => modules.startHostOp(transport, 'linux-root', op),
    poll: async (...args) => nativeProgress(await modules.pollHostOp(transport, ...args)),
    resume: (op, decision) => modules.resumeHostOp(transport, 'linux-root', op, decision),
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
