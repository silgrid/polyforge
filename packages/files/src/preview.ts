import type { Principal } from '@polyforge/contract';
import { sessionMarker } from '@polyforge/contract/host';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, relative, sep } from 'node:path';
import { failure, runFile } from '@polyforge/kernel';
import { contains } from './access.ts';

/**
 * The launcher's container ingress (launcher/common.mjs ingressPort), the built-in AIHub and the container engine's own
 * listeners (Kiri, 设置 › 开发环境 › 容器引擎: 80 and 443 for its container names — below 1024, so refused as privileged
 * first — and 47391, its build image cache). The built-in AIHub's port is the one the host's launcher named in
 * station.env (PF_STATION_AIHUB_PORT; the container host's hub.mjs keeps 8420 and sets nothing).
 */
const aihubPort = Number(process.env.PF_STATION_AIHUB_PORT ?? '8420');
export const hostPorts = [30141, aihubPort, 80, 443, 47391] as const;

const previewPath = /^\/preview\/([1-9][0-9]{0,4})(\/.*)?$/;
const tableMs = 1_000;
const maxCommand = 80;
const maxPlace = 60;

/**
 * Whether a request's target names a preview address (its path, dot segments resolved): the station hands only these
 * upgrades to `upgrade`, and keeps its request IDs off them.
 */
export function isPreviewTarget(target: string | undefined): boolean {
  const path = URL.parse(target ?? '', 'http://host')?.pathname;
  return path === '/preview' || !!path?.startsWith('/preview/');
}

/** The port a preview path names; `slash` when it lacks the slash after the port; undefined when it is no preview address. */
export function previewPort(pathname: string): { port: number; slash: boolean } | undefined {
  const match = previewPath.exec(pathname);
  const port = Number(match?.[1]);
  if (!match || port > 65_535) return;
  return { port, slash: match[2] !== undefined };
}

/**
 * One listening TCP socket of the kernel's table (`/proc/net/tcp`, `tcp6`), or of lsof's on a Mac: there `inode` is the
 * pid that holds it and `command` that process's name.
 */
export type Listener = { port: number; address: string; uid: number; inode: string; command?: string };

/** The listening sockets of `/proc/net/tcp` or `/proc/net/tcp6` text: state 0A, the address as the kernel wrote it. */
export function parseListeners(text: string): Listener[] {
  const listeners: Listener[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const local = /^([0-9A-F]{8}|[0-9A-F]{32}):([0-9A-F]{4})$/.exec(fields[1] ?? '');
    if (!local || fields[3] !== '0A' || !/^\d+$/.test(fields[7] ?? '') || !/^\d+$/.test(fields[9] ?? '')) continue;
    listeners.push({ port: parseInt(local[2], 16), address: address(local[1]), uid: Number(fields[7]), inode: fields[9] });
  }
  return listeners;
}

/**
 * The listening sockets of `lsof -F pcun`: a process's lines (p, c, u) and then its sockets' (f, n). lsof names a
 * wildcard `*` in either family: it is taken as `::`, which is tried over IPv6 and then IPv4.
 */
export function parseLsof(text: string): Listener[] {
  const listeners: Listener[] = [];
  let [pid, command, uid] = ['', '', -1];
  for (const line of text.split('\n')) {
    const value = line.slice(1);
    if (line[0] === 'p') pid = value;
    else if (line[0] === 'c') command = unescaped(value);
    else if (line[0] === 'u') uid = Number(value);
    const [, ip, port] = /^n(\*|\[[0-9a-f:.]+\]|[0-9.]+):(\d+)$/.exec(line) ?? [];
    if (port) listeners.push({ port: Number(port), address: ip === '*' ? '::' : ip.replace(/[[\]]/g, ''), uid, inode: pid, command });
  }
  return listeners;
}

/** lsof writes a byte it does not print as `\xe9`. */
const unescaped = (text: string) => text.replace(/(?:\\x[0-9a-f]{2})+/g, bytes => Buffer.from(bytes.replaceAll('\\x', ''), 'hex').toString('utf8'));

/** lsof's output; it exits 1 when it left something out, and what it did list still counts. */
const runLsof = async (args: string[]) =>
  (await runFile('/usr/sbin/lsof', args, { timeoutMs: 10_000, env: { LC_ALL: 'C' }, maxBuffer: 4 * 1024 * 1024 })).stdout;

/** The kernel's hex address (each 32-bit word in host order, little-endian here) as text; an IPv4-mapped one as IPv4. */
function address(hex: string): string {
  const words = hex.match(/.{8}/g)!.map(word => word.match(/../g)!.reverse().join(''));
  const bytes = words.join('').match(/../g)!.map(byte => parseInt(byte, 16));
  if (bytes.length === 4) return bytes.join('.');
  if (bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 255 && bytes[11] === 255) return bytes.slice(12).join('.');
  const groups = Array.from({ length: 8 }, (_, i) => (bytes[2 * i] << 8 | bytes[2 * i + 1]).toString(16));
  // The longest run of zero groups (two or more) becomes `::`.
  let best = [-1, 0];
  for (let i = 0; i < 8;) {
    let j = i;
    while (j < 8 && groups[j] === '0') j++;
    if (j - i > best[1]) best = [i, j - i];
    i = j > i ? j : i + 1;
  }
  if (best[1] < 2) return groups.join(':');
  return `${groups.slice(0, best[0]).join(':')}::${groups.slice(best[0] + best[1]).join(':')}`;
}

/**
 * Where to connect for a listener's address, in order: the loopback of its family for a wildcard, else the address
 * itself; `::` also 127.0.0.1 after ::1, for a host without ::1 (Linux's `::` takes IPv4 unless bindv6only).
 */
const targets = (address: string) => address === '0.0.0.0' ? ['127.0.0.1'] : address === '::' ? ['::1', '127.0.0.1'] : [address];
const rank = (address: string) => address === '0.0.0.0' ? 0 : address.startsWith('127.') ? 1 : address === '::' ? 2 : address === '::1' ? 3 : 4;

export type Verdict = { ok: true; addresses: string[] } | { ok: false; status: 403 | 404; reason: 'privileged' | 'host' | 'user' | 'closed' };
/** Who started a listener: a session (its id), the host's terminal, a step (its work item), or unknown (null). */
export type PortOwner = { kind: 'session'; id: string } | { kind: 'terminal' } | { kind: 'work-item'; id: string };
export type PreviewPort = { port: number; process: string | null; cwd: string | null; owner: PortOwner | null };

const markerId = /^[A-Za-z0-9_-]{1,128}$/;

export type PreviewOptions = {
  /** The host's own service ports: hostPorts and the station's PF_STATION_PORT. */
  denied: Iterable<number>;
  /** The preview origin of a host origin (origins.ts previewOf), which the port list names for the 网页 tab. */
  previewOf?: (home: URL) => URL | undefined;
  /** The workstation root: a process's folder is named relative to it. */
  workspace: string;
  home?: string;
  /** Test only: a stand-in for /proc. */
  proc?: string;
  /** Test only: a stand-in for a Mac's lsof. */
  lsof?: (args: string[]) => Promise<string>;
  /** Test only: the user whose listeners are forwarded, else this process's. */
  uid?: number;
};

type Table = { at: number; listeners: Map<number, Listener[]>; own: Set<string> };

export function createPreview({ denied, previewOf = () => undefined, workspace, home = homedir(), proc = '/proc', lsof = runLsof,
  uid = process.getuid?.() ?? -1 }: PreviewOptions) {
  const mac = process.platform === 'darwin';
  const deniedPorts = new Set(denied);
  let table: Promise<Table> | undefined;

  async function read(): Promise<Table> {
    const found = mac ? parseLsof(await lsof(['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcun']))
      : (await Promise.all(['tcp', 'tcp6'].map(name => readFile(`${proc}/net/${name}`, 'utf8').catch(() => '')))).flatMap(parseListeners);
    const listeners = new Map<number, Listener[]>();
    for (const listener of found) listeners.set(listener.port, [...listeners.get(listener.port) ?? [], listener]);
    return { at: performance.now(), listeners, own: mac ? new Set([String(process.pid)]) : await sockets(`${proc}/self`) };
  }

  /** The table at most a second old; `fresh` reads it again unless it was read just now (a server that just started). */
  async function current(fresh = false): Promise<Table> {
    const held = table;
    const cached = held && await held;
    if (cached && performance.now() - cached.at < (fresh ? 50 : tableMs)) return cached;
    if (table && table !== held) return table; // another caller began to read it meanwhile
    const reading = read();
    table = reading;
    return reading;
  }

  /** Whether `port` may be previewed, and the addresses its listener answers on, to try in order. */
  async function check(port: number): Promise<Verdict> {
    if (port < 1024) return { ok: false, status: 403, reason: 'privileged' };
    if (deniedPorts.has(port)) return { ok: false, status: 403, reason: 'host' };
    let found = (await current()).listeners.get(port);
    if (!found) found = (await current(true)).listeners.get(port);
    if (!found) return { ok: false, status: 404, reason: 'closed' };
    const { own } = await current();
    if (found.some(listener => own.has(listener.inode))) return { ok: false, status: 403, reason: 'host' };
    // Only the host service's own user: a root process (Kiri's container engine, say) or another account's stays out.
    const mine = found.filter(listener => listener.uid === uid);
    if (!mine.length) return { ok: false, status: 403, reason: 'user' };
    return { ok: true, addresses: targets(mine.toSorted((a, b) => rank(a.address) - rank(b.address))[0].address) };
  }

  /** The ports `check` admits, each with the command and folder of the process that listens there (null when unknown). */
  async function ports(): Promise<PreviewPort[]> {
    const { listeners } = await current(true);
    const admitted: number[] = [];
    for (const port of [...listeners.keys()].sort((a, b) => a - b)) if ((await check(port)).ok) admitted.push(port);
    if (mac) return darwinPorts(admitted.map(port => listeners.get(port)!.find(listener => listener.uid === uid)!));
    const owners = new Map<string, string>();
    const wanted = new Set(admitted.flatMap(port => listeners.get(port)!.map(listener => listener.inode)));
    for (const pid of (await readdir(proc).catch(() => [])).filter(name => /^\d+$/.test(name))) {
      for (const inode of await sockets(`${proc}/${pid}`)) if (wanted.has(inode) && !owners.has(inode)) owners.set(inode, pid);
    }
    return Promise.all(admitted.map(async port => {
      const pid = listeners.get(port)!.map(listener => owners.get(listener.inode)).find(Boolean);
      if (!pid) return { port, process: null, cwd: null, owner: null };
      const [command, cwd, environ] = await Promise.all([readFile(`${proc}/${pid}/cmdline`, 'utf8').catch(() => ''),
        readlink(`${proc}/${pid}/cwd`).catch(() => ''), readFile(`${proc}/${pid}/environ`, 'utf8').catch(() => '')]);
      return { port, process: summary(command) || null, cwd: cwd ? place(cwd) : null, owner: ownerOf(environ) };
    }));
  }

  /** The port rows on a Mac: lsof names each process and its folder; nothing tells who started it. */
  async function darwinPorts(found: Listener[]): Promise<PreviewPort[]> {
    const cwds = new Map<string, string>();
    if (found.length) {
      let pid = '';
      const pids = [...new Set(found.map(listener => listener.inode))];
      for (const line of (await lsof(['-a', '-d', 'cwd', '-p', pids.join(','), '-F', 'pn'])).split('\n')) {
        if (line[0] === 'p') pid = line.slice(1);
        else if (line.startsWith('n/')) cwds.set(pid, unescaped(line.slice(1)));
      }
    }
    return found.map(({ port, inode, command }) => {
      const cwd = cwds.get(inode);
      return { port, process: command || null, cwd: cwd ? place(cwd) : null, owner: null };
    });
  }

  /** The session marker, else a step's PF_WI_ID, from a NUL-separated environment; no other variable is kept. */
  function ownerOf(environ: string): PortOwner | null {
    let session: string | undefined;
    let item: string | undefined;
    for (const entry of environ.split('\0')) {
      if (entry.startsWith(`${sessionMarker}=`)) session = entry.slice(sessionMarker.length + 1);
      else if (entry.startsWith('PF_WI_ID=')) item = entry.slice(9);
    }
    if (session === 'terminal') return { kind: 'terminal' };
    if (session !== undefined) return markerId.test(session) ? { kind: 'session', id: session } : null;
    return item !== undefined && markerId.test(item) ? { kind: 'work-item', id: item } : null;
  }

  /** `node /a/b/vite --base /x/` → `node vite --base /x/`: the program and its script by name, at most 80 characters. */
  function summary(cmdline: string): string {
    const args = cmdline.split('\0').filter(Boolean).map((arg, i) => i < 2 && arg.startsWith('/') ? basename(arg) : arg);
    const text = args.join(' ');
    return text.length > maxCommand ? `${text.slice(0, maxCommand - 1)}…` : text;
  }

  /** A folder relative to the workstation root or as `~/…`, its last three names when it is long. */
  function place(cwd: string): string {
    const named = contains(workspace, cwd) && cwd !== workspace ? relative(workspace, cwd)
      : contains(home, cwd) ? `~${cwd === home ? '' : `/${relative(home, cwd)}`}` : cwd;
    return named.length > maxPlace ? `…/${named.split(sep).slice(-3).join('/')}` : named;
  }

  async function list(_principal: Principal, input: { origin: URL; query: string }, signal: AbortSignal) {
    if (input.query) throw failure(400, '预览端口列表不接受查询参数。');
    const listed = await ports();
    signal.throwIfAborted();
    return { ports: listed, origin: previewOf(input.origin)?.origin ?? null };
  }

  return { check, ports, list };
}

/** The socket inodes a process (`/proc/<pid>` or `/proc/self`) holds open; empty when its descriptors cannot be read. */
async function sockets(dir: string): Promise<Set<string>> {
  const found = new Set<string>();
  const fds = await readdir(`${dir}/fd`).catch(() => []);
  await Promise.all(fds.map(async fd => {
    const link = await readlink(`${dir}/fd/${fd}`).catch(() => '');
    const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
    if (inode) found.add(inode);
  }));
  return found;
}
