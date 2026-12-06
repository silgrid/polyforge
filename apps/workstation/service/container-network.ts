import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import type { ContainerNetworkView } from './host-health.ts';

// 健康检查 › 容器网络 (beta.1 #310, owner 12-06): while the container engine (Kiri, host-containers.ts) runs, one check
// tries what a terminal's `docker run -p` needs — a bridge network and a published port — once, through the engine's
// own API on its socket: a temporary bridge network, an image imported from an empty tar (nothing downloaded), and a
// container on that network publishing 127.0.0.1::9 is started. The engine wires the network and the port before it
// runs the container's command, so a command that does not exist (the image is empty) still proves both; a network
// the kernel cannot NAT fails the start (Kiri writes nftables masquerade and nat rules itself: a kernel without
// nft_masq / nft_nat that cannot load them — `/proc/sys/kernel/modprobe` empty — answers "network: No such file or
// directory (os error 2)"). Then all three go, and leftovers of an earlier try (a station killed mid-try) go first.
// About 0.3 s on a warm engine. An engine that cannot import an image is tried with the network alone, which cannot
// prove -p: 提醒, never 需要处理. The row's fix for Linux is the command the owner runs as root on the server that runs
// this host; on a Mac the kernel is the app's own virtual machine's (the app's update). Not an entry: the station asks
// its own engine; a step agent reaches the same socket anyway, which is what the engine is for.

export const probePrefix = 'pf-health-probe-';
const callMs = 20_000;
/** An empty tar: two zero blocks. */
const emptyTar = Buffer.alloc(1024);
/** The fix on a Linux server, as root (the modules load now and at every boot). */
export const loadModulesCommand = "modprobe nft_masq nft_nat && printf 'nft_masq\\nnft_nat\\n' > /etc/modules-load.d/polyforge-kiri.conf";

type Answer = { status: number; body: string };
/** One call of the engine's API. */
export type DockerCall = (method: string, path: string, body?: Buffer | object, signal?: AbortSignal) => Promise<Answer>;

/** The engine API on a unix socket. */
export function dockerApi(socket: string, timeoutMs = callMs): DockerCall {
  return (method, path, body, signal) => new Promise<Answer>((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string> = payload === undefined ? {} : {
      'content-type': Buffer.isBuffer(body) ? 'application/x-tar' : 'application/json', 'content-length': String(payload.length) };
    const req = request({ socketPath: socket, path, method, headers, timeout: timeoutMs,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { if (text.length < 64 * 1024) text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text })).on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`))).on('error', reject);
    req.end(payload);
  });
}

/** The engine's own words of a refusal (`{"message": …}`), else its body. */
function message({ status, body }: Answer): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message;
  } catch { /* not JSON */ }
  return body.trim() || `HTTP ${status}`;
}

const ok = (answer: Answer) => answer.status >= 200 && answer.status < 300;

/**
 * Whether the engine's words say the network could not be wired (not a busy port, not a missing image). An `os error`
 * alone says nothing about it: Kiri's missing-module answer names the network ("network: … (os error 2)").
 */
export function networkFailure(text: string): boolean {
  if (/port is already allocated|address already in use/i.test(text)) return false;
  return /\bnetwork\b|nft|netlink|masquerade|\bnat\b|iptables/i.test(text);
}

/** The empty image's command, which does not exist: an engine that says so has wired the network and the port first. */
const missingEntry = '/pf-none';

/** The kernel facts the sentence names: nft_masq loaded (`/proc/modules`) and module autoload on (`kernel.modprobe` set). */
export type KernelFacts = { masq?: boolean; autoload?: boolean };

export async function kernelFacts(proc = '/proc'): Promise<KernelFacts> {
  const [modules, modprobe] = await Promise.all([readFile(join(proc, 'modules'), 'utf8').catch(() => undefined),
    readFile(join(proc, 'sys', 'kernel', 'modprobe'), 'utf8').catch(() => undefined)]);
  return { ...(modules !== undefined && { masq: /^nft_masq /m.test(modules) }),
    ...(modprobe !== undefined && { autoload: modprobe.trim() !== '' }) };
}

/** The row of a network the engine could not wire. */
export function brokenNetwork(platform: 'linux' | 'mac', kernel: KernelFacts, detail: string): ContainerNetworkView {
  const lead = '容器的 bridge 网络和端口映射（-p）用不了';
  if (platform === 'mac') {
    return { status: 'fail', summary: `${lead}：此 Mac 应用内置的 Linux 内核缺少 nftables 的 NAT 支持。只有 --network host 和 none 能用；请更新应用。`,
      detail };
  }
  const why = kernel.masq === false ? kernel.autoload === false ? '内核没有载入 nft_masq，也关闭了模块的自动加载' : '内核没有载入 nft_masq'
    : '容器引擎配不上 NAT 规则';
  return { status: 'fail', summary: `${lead}：${why}。只有 --network host 和 none 能用。在运行此主机的 Linux 服务器上以 root 执行下面的命令（同时写进 ` +
    '/etc/modules-load.d/，重启后仍生效），然后重新检查。', command: loadModulesCommand, detail };
}

/** Removes every container, network and image whose name starts with `prefix` (an earlier try's leftovers, or this one's). */
async function sweep(call: DockerCall, prefix: string): Promise<void> {
  const list = async (path: string) => {
    const answer = await call('GET', path).catch(() => undefined);
    if (!answer || !ok(answer)) return [];
    try { return JSON.parse(answer.body) as Record<string, unknown>[]; } catch { return []; }
  };
  const names = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  for (const container of await list('/containers/json?all=1')) {
    if (names(container.Names).some(name => name.replace(/^\//, '').startsWith(prefix))) {
      await call('DELETE', `/containers/${encodeURIComponent(String(container.Id))}?force=1`).catch(() => undefined);
    }
  }
  for (const network of await list('/networks')) {
    if (typeof network.Name === 'string' && network.Name.startsWith(prefix)) {
      await call('DELETE', `/networks/${encodeURIComponent(network.Name)}`).catch(() => undefined);
    }
  }
  for (const image of await list('/images/json')) {
    for (const tag of names(image.RepoTags).filter(name => name.startsWith(prefix))) {
      await call('DELETE', `/images/${encodeURIComponent(tag)}?force=1`).catch(() => undefined);
    }
  }
}

export type ProbeOptions = {
  call: DockerCall;
  platform: 'linux' | 'mac';
  signal: AbortSignal;
  /** Where the kernel facts are read (tests: a fixture). */
  proc?: string;
  /** The names' prefix (a test on a shared engine gives its own). */
  prefix?: string;
};

/** One try of the container network; never throws for what the engine answers. */
export async function probeContainerNetwork({ call, platform, signal, proc = '/proc', prefix = probePrefix }: ProbeOptions):
  Promise<ContainerNetworkView> {
  const id = randomUUID().slice(0, 8);
  const name = `${prefix}${id}`;
  const image = `${prefix}image`;
  const broken = async (words: string) => brokenNetwork(platform, await kernelFacts(proc), words);
  const other = (step: string, words: string): ContainerNetworkView =>
    ({ status: 'warn', summary: `容器网络没能检查：${step}没有成功，见原文。`, detail: words });
  await sweep(call, prefix);
  try {
    const imported = await call('POST', `/images/create?fromSrc=-&repo=${encodeURIComponent(image)}&tag=${id}`, emptyTar, signal);
    const network = await call('POST', '/networks/create', { Name: name, Driver: 'bridge', CheckDuplicate: true }, signal);
    if (!ok(network)) return networkFailure(message(network)) ? broken(message(network)) : other('建临时网络', message(network));
    if (!ok(imported)) {
      return { status: 'warn', summary: '容器的 bridge 网络能建，但端口映射（-p）没能检查：容器引擎不能导入空镜像。',
        detail: message(imported) };
    }
    const created = await call('POST', `/containers/create?name=${encodeURIComponent(name)}`, {
      Image: `${image}:${id}`, Cmd: [missingEntry], ExposedPorts: { '9/tcp': {} },
      HostConfig: { NetworkMode: name, PortBindings: { '9/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] } },
    }, signal);
    if (!ok(created)) return networkFailure(message(created)) ? broken(message(created)) : other('建临时容器', message(created));
    const started = await call('POST', `/containers/${encodeURIComponent(name)}/start`, undefined, signal);
    // An engine that runs the command within the start (not after it, as Kiri does) refuses it for the missing command,
    // after the network and the port were wired.
    if (ok(started) || message(started).includes(missingEntry)) return { status: 'pass', summary: '容器的 bridge 网络和端口映射（-p）可用。' };
    return networkFailure(message(started)) ? broken(message(started)) : other('启动临时容器', message(started));
  } catch (error) {
    signal.throwIfAborted();
    return { status: 'warn', summary: '容器网络没能检查：容器引擎没有回答。', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    await sweep(call, prefix);
  }
}
