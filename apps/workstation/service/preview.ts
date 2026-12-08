import { readdir, readFile, readlink } from 'node:fs/promises';
import { request } from 'node:http';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream';
import { homedir } from 'node:os';
import { basename, relative, sep } from 'node:path';
import { sessionCookie } from './auth.ts';
import { contains } from './config.ts';
import { HttpError, json } from './http.ts';
import type { RouteHandler } from './workspace-index.ts';

// The preview (polyforge#286 dev.31 PREVIEW): `/preview/<port>/…` of the station forwards to a dev server an agent
// started inside the host, so a browser or a phone opens a prototype through whichever way it reaches the host (the
// HTTPS front, 对外访问's ts.net name, the Mac app's loopback). The station's gate admits a request first — its Host,
// 对外访问's D2, the same origin, the host login (station.ts) — and this module then picks the port's listener from the
// kernel's socket table and forwards to it, WebSocket upgrades included.
//
// The path is forwarded as it is, prefix and all: the dev server serves under the base /preview/<port>/ (the session
// rules tell an agent so, adapters/session-rules.ts). It sees a local request: Host `localhost:<port>`, the host's
// Origin and Referer as `http://localhost:<port>`, no proxy headers and not the host's login cookie, so the host checks
// of Vite, webpack-dev-server and Next.js pass as they do on the machine itself.
//
// 端口 (PORTS, polyforge#308): the list also names who started each listener — the session or the terminal, by the
// marker the station puts in its children's environment (sessionMarker), or a step by its work item.
//
// 网页 tab: the page shows a port in an iframe of its preview origin (origins.ts; the frame page, preview-frame.ts, holds
// the dev page in a frame of its own). A dev page on the host origin itself is never framed (station.ts): it would be
// the host page's own origin. For a dev page the frame page holds (a same-origin iframe of the preview origin) the dev
// server's X-Frame-Options and CSP frame-ancestors give way to frame-ancestors of that origin and its host origin only:
// the clickjacking protection then still holds against every other page; a new tab, a typed address and a native
// client keep the dev server's own.
//
// Step agents: no. A step agent holds no host login (only the local token the station mints for its dispatch, which
// reaches the station over its socket), so this route answers it 401; it needs none either, since a step runs inside
// the same host and opens localhost:<port> directly. The same holds for GET /api/preview/ports and the preview origins.

/**
 * The launcher's container ingress (launcher/common.mjs ingressPort), the built-in AIHub (launcher/hub.mjs hubPort) and
 * the container engine's own listeners (Kiri, 设置 › 开发环境 › 容器引擎: 80 and 443 for its container names — below 1024,
 * so refused as privileged first — and 47391, its build image cache).
 */
export const hostPorts = [30141, 8420, 80, 443, 47391] as const;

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

/** One listening TCP socket of the kernel's table (`/proc/net/tcp`, `tcp6`). */
export type Listener = { port: number; address: string; uid: number; inode: string };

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

/**
 * The environment variable naming the session (its id) or `terminal` in every process a native session or the terminal
 * starts (adapters/pi.ts, adapters/claude.ts, workspace-shell.ts): inherited, it survives a dev server going to the
 * background. Not a credential. pf's own PF_SESSION_ID is retired and stripped from steps, hence a name of the station's.
 */
export const sessionMarker = 'PF_STATION_SESSION';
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
  /** Test only: the user whose listeners are forwarded, else this process's. */
  uid?: number;
};

type Table = { at: number; listeners: Map<number, Listener[]>; own: Set<string> };

export function createPreview({ denied, previewOf = () => undefined, workspace, home = homedir(), proc = '/proc', uid = process.getuid?.() ?? -1 }: PreviewOptions) {
  const deniedPorts = new Set(denied);
  let table: Promise<Table> | undefined;
  /** Open WebSocket tunnels and forwarded requests: the station's close ends them (closeAllConnections misses tunnels). */
  const open = new Set<{ destroy(): void }>();

  async function read(): Promise<Table> {
    const texts = await Promise.all(['tcp', 'tcp6'].map(name => readFile(`${proc}/net/${name}`, 'utf8').catch(() => '')));
    const listeners = new Map<number, Listener[]>();
    for (const listener of texts.flatMap(parseListeners)) listeners.set(listener.port, [...listeners.get(listener.port) ?? [], listener]);
    return { at: performance.now(), listeners, own: await sockets(`${proc}/self`) };
  }

  /** The table at most a second old; `fresh` reads it again unless it was read just now (a server that just started). */
  async function current(fresh = false): Promise<Table> {
    const cached = table && await table;
    if (cached && performance.now() - cached.at < (fresh ? 50 : tableMs)) return cached;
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

  /**
   * The station gate admitted the request: forward it to the port's listener, or answer why not with a page. `framedBy`:
   * the request came to the preview origin of that host origin.
   */
  async function serve(req: IncomingMessage, res: ServerResponse, url: URL, origin: URL, framedBy?: URL): Promise<void> {
    const named = previewPort(url.pathname);
    if (!named) return refusePage(res, 400);
    if (!named.slash) {
      res.writeHead(308, { location: `${url.pathname}/${url.search}` }).end();
      return;
    }
    const verdict = await check(named.port);
    if (!verdict.ok) return portPage(res, named.port, verdict);
    const peer = await connectFirst(verdict.addresses, named.port).catch(() => undefined);
    if (!peer) return unreachable(res, url, named.port);
    if (res.destroyed) return void peer.destroy();
    const upstream = request({ createConnection: () => peer, method: req.method, path: url.pathname + url.search,
      headers: forwardHeaders(req, origin, named.port), setHost: false });
    const done = { destroy: () => { upstream.destroy(); res.destroy(); } };
    open.add(done);
    res.once('close', () => {
      open.delete(done);
      if (!res.writableFinished) upstream.destroy();
    });
    upstream.on('response', answer => {
      // The dev server's answer as it wrote it: not the station's own no-store and nosniff (station.ts).
      res.removeHeader('cache-control');
      res.removeHeader('x-content-type-options');
      res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answerHeaders(answer, named.port, false,
        framedBy && heldByFrame(req) ? framedBy : undefined));
      pipeline(answer, res, () => undefined);
    });
    upstream.on('error', () => {
      // A body still arriving is read and dropped (pipe has already unpiped it): destroying the request would reset the
      // browser's connection before it reads the 502 page.
      req.unpipe(upstream);
      req.resume();
      if (!res.headersSent) unreachable(res, url, named.port);
      else res.destroy();
    });
    req.pipe(upstream);
  }

  /** A WebSocket (or any upgrade) the station gate admitted: tunnel it to the listener once it switches protocols. */
  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, origin: URL): Promise<void> {
    const named = previewPort(url.pathname);
    const verdict = named?.slash ? await check(named.port) : undefined;
    if (!named?.slash || !verdict?.ok) {
      const status = !named?.slash ? 400 : verdict && !verdict.ok ? verdict.status : 400;
      return rawReply(socket, status, status === 400 ? '预览地址无效。' : status === 404 ? '端口上没有服务在监听。' : '这个端口不能预览。');
    }
    const peer = await connectFirst(verdict.addresses, named.port).catch(() => undefined);
    if (!peer) return rawReply(socket, 502, `连不上端口 ${named.port} 上的服务。`);
    if (socket.destroyed) return void peer.destroy();
    const upstream: ClientRequest = request({ createConnection: () => peer, method: req.method, path: url.pathname + url.search,
      headers: forwardHeaders(req, origin, named.port, true), setHost: false });
    const tunnel = { destroy: () => { upstream.destroy(); socket.destroy(); } };
    open.add(tunnel);
    socket.once('close', () => {
      open.delete(tunnel);
      upstream.destroy();
    });
    socket.on('error', () => socket.destroy());
    upstream.on('upgrade', (answer, peer, peerHead) => {
      peer.on('error', () => peer.destroy());
      peer.once('close', () => socket.destroy());
      socket.once('close', () => peer.destroy());
      socket.write(`HTTP/1.1 101 ${answer.statusMessage || 'Switching Protocols'}\r\n${headerLines(answerHeaders(answer, named.port, true))}\r\n`);
      if (peerHead.length) socket.write(peerHead);
      if (head.length) peer.write(head);
      peer.pipe(socket);
      socket.pipe(peer);
    });
    upstream.on('response', answer => {
      // The dev server refused the upgrade (Vite without its token, say): its answer goes back as it is.
      socket.write(`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage ?? ''}\r\n${headerLines([...answerHeaders(answer, named.port),
        'connection', 'close'])}\r\n`);
      answer.pipe(socket);
    });
    upstream.on('error', () => rawReply(socket, 502, `连不上端口 ${named.port} 上的服务。`));
    upstream.end();
  }

  /** The answer to a request the gate refused for its login or its origin: a page the browser shows. */
  function refusePage(res: ServerResponse, status: 400 | 401 | 403): void {
    if (status === 401) return page(res, 401, '请先登录主机', ['预览只对已登录主机的浏览器开放。请先打开主机页面登录，再回到这个链接。'], { actions: [{ href: '/app/', text: '打开主机页面' }] });
    if (status === 403) return page(res, 403, '请求来源不被允许', ['预览链接只能从主机页面打开，或直接输入到地址栏。']);
    return page(res, 400, '预览地址无效', ['预览地址的格式是 /preview/<端口>/，端口是主机里开发服务器监听的端口。']);
  }

  async function portPage(res: ServerResponse, port: number, verdict: Verdict & { ok: false }): Promise<void> {
    if (verdict.reason === 'privileged') return page(res, 403, `端口 ${port} 不能预览`, ['1024 以下的端口不转发。']);
    if (verdict.reason === 'host') return page(res, 403, `端口 ${port} 不能预览`, ['这是主机自身的服务端口。']);
    if (verdict.reason === 'user') return page(res, 403, `端口 ${port} 不能预览`, ['它由另一个用户的进程监听；预览只转发与主机服务同一用户的进程。']);
    const others = await ports().catch(() => []);
    page(res, 404, `端口 ${port} 上没有服务在监听`, [`在主机里启动开发服务器时把 /preview/${port}/ 设为 base（例如 vite --base /preview/${port}/），再刷新本页。`],
      { reasons: causes, list: { title: others.length ? '主机里正在监听的端口：' : '主机里现在没有可预览的端口。',
        links: others.map(row => ({ href: `/preview/${row.port}/`, text: `${row.port}${row.process ? ` · ${row.process}` : ''}` })) },
      actions: [{ href: `/preview/${port}/`, text: '重试' }, backHome] });
  }

  /** 502: the listener is there but does not answer (exited, restarting); the page retries itself every 5 s. */
  function unreachable(res: ServerResponse, url: URL, port: number): void {
    page(res, 502, `连不上端口 ${port} 上的服务`, ['服务可能刚退出或正在重启，本页每 5 秒自动重试。'],
      { reasons: causes, refresh: 5, actions: [{ href: `${url.pathname}${url.search}`, text: '重试' }, backHome] });
  }

  /** GET /api/preview/ports: the page's 「预览」 list, and where the 网页 tab loads a port (null: no 网页 tab). */
  const route: RouteHandler = async (req, res, url, { verify, origin }) => {
    if (url.pathname !== '/api/preview/ports') return false;
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, '预览端口列表不接受查询参数。');
    const listed = await ports();
    verify();
    json(res, 200, { ports: listed, origin: previewOf(origin)?.origin ?? null });
    return true;
  };

  function close(): void {
    for (const item of open) item.destroy();
    open.clear();
  }

  return { check, ports, serve, upgrade, refusePage, route, close };
}

/** A connection to `port` at the first of `addresses` that takes it; rejects with the last one's error. */
function connectFirst(addresses: string[], port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const attempt = (at: number) => {
      const socket = connect({ host: addresses[at], port });
      const failed = (error: Error) => {
        socket.destroy();
        if (at + 1 < addresses.length) attempt(at + 1);
        else reject(error);
      };
      socket.once('error', failed);
      socket.once('connect', () => {
        socket.off('error', failed);
        // Until the request takes the socket over (its own error listener), an error must not go unhandled.
        socket.on('error', () => undefined);
        resolve(socket);
      });
    };
    attempt(0);
  });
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

// Hop-by-hop headers (RFC 9110 §7.6.1) and the ones a proxy in front of the host adds: never forwarded.
const hopByHop = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding',
  'upgrade', 'expect', 'host', 'forwarded', 'x-real-ip']);
const proxyAdded = /^(x-forwarded-|tailscale-)/;

/** The request's headers as the dev server gets them (raw pairs, duplicates kept): a local request, see the top. */
function forwardHeaders(req: IncomingMessage, origin: URL, port: number, upgrading = false): string[] {
  const local = `http://localhost:${port}`;
  const named = new Set(String(req.headers.connection ?? '').toLowerCase().split(',').map(name => name.trim()).filter(Boolean));
  const out = ['host', `localhost:${port}`];
  const raw = req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    let value = raw[i + 1];
    if (hopByHop.has(name) || named.has(name) || proxyAdded.test(name)) continue;
    if (name === 'origin' && value === origin.origin) value = local;
    else if (name === 'referer' && (value === origin.origin || value.startsWith(`${origin.origin}/`))) value = local + value.slice(origin.origin.length);
    else if (name === 'cookie') {
      value = value.split(';').map(part => part.trim()).filter(part => part && !sessionCookie.test(part)).join('; ');
      if (!value) continue;
    }
    out.push(raw[i], value);
  }
  if (upgrading) out.push('connection', 'Upgrade', 'upgrade', String(req.headers.upgrade));
  return out;
}

/**
 * Whether a preview origin's request is a dev page loading in a frame of that same origin (the frame page's, or one a
 * dev page opens); a request without Fetch Metadata (a native client) is not one.
 */
function heldByFrame(req: IncomingMessage): boolean {
  return req.headers['sec-fetch-dest'] === 'iframe' && req.headers['sec-fetch-site'] === 'same-origin';
}

/** A Content-Security-Policy without its frame-ancestors directive; empty when nothing else was in it. */
function withoutFrameAncestors(policy: string): string {
  return policy.split(';').map(part => part.trim()).filter(part => part && !/^frame-ancestors(\s|$)/i.test(part)).join('; ');
}

/**
 * The dev server's answer headers as the browser gets them (raw pairs): see the module comment for what changes.
 * `framedBy`: a dev page in a frame of the preview origin of that host origin (heldByFrame).
 */
function answerHeaders(answer: IncomingMessage, port: number, upgraded = false, framedBy?: URL): string[] {
  const framed = framedBy !== undefined;
  const named = new Set(String(answer.headers.connection ?? '').toLowerCase().split(',').map(name => name.trim()).filter(Boolean));
  const out: string[] = [];
  const raw = answer.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    let value = raw[i + 1];
    // A 101 keeps its Connection and Upgrade: they are the switch itself.
    if (!(upgraded && (name === 'connection' || name === 'upgrade')) && (hopByHop.has(name) || named.has(name))) continue;
    // A page under /preview/ never reaches the host page's login or its service worker (/app/sw.js).
    if (name === 'service-worker-allowed' || name === 'clear-site-data') continue;
    if (name === 'set-cookie' && sessionCookie.test(value.trimStart())) continue;
    if (name === 'location') value = localLocation(value, port);
    // The 网页 tab: the dev server's refusal to be framed gives way to the frame-ancestors added below.
    if (framed && name === 'x-frame-options') continue;
    if (framed && name === 'content-security-policy') {
      value = withoutFrameAncestors(value);
      if (!value) continue;
    }
    out.push(raw[i], value);
  }
  if (framed) out.push('content-security-policy', `frame-ancestors 'self' ${framedBy.origin}`);
  return out;
}

/** A redirect to the dev server's own local address becomes the same path on the host; any other stays. */
function localLocation(value: string, port: number): string {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.port !== String(port) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return value;
  return `${url.pathname}${url.search}${url.hash}`;
}

const headerLines = (pairs: string[]) => {
  let text = '';
  for (let i = 0; i < pairs.length; i += 2) text += `${pairs[i]}: ${pairs[i + 1]}\r\n`;
  return text;
};

/** A plain-text answer on an upgrade's socket, which then closes. */
export function rawReply(socket: Duplex, status: number, message: string, headers: Record<string, string> = {}): void {
  if (socket.destroyed) return;
  const body = Buffer.from(`${message}\n`);
  const extra = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
  socket.end(`HTTP/1.1 ${status} ${statusText[status] ?? 'Error'}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${body.length}\r\n${extra}connection: close\r\n\r\n${body}`);
}

const statusText: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 502: 'Bad Gateway', 503: 'Service Unavailable' };

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string) => text.replace(/[&<>"']/g, char => entities[char]);

type Link = { href: string; text: string };
type PageParts = {
  /** The usual causes, listed under 「常见原因」. */
  reasons?: readonly string[];
  /** A titled list of links (the ports that do listen). */
  list?: { title: string; links: Link[] };
  /** Buttons: 重试, 返回主机, 打开主机页面. */
  actions?: Link[];
  /** Seconds until the page reloads itself. */
  refresh?: number;
};

const backHome: Link = { href: '/app/', text: '返回主机' };
const causes = ['服务没有启动或已经退出', '端口不对', '开发服务器没有用 /preview/<端口>/ 作 base', '服务跑在别的网络里（例如另一个容器），主机看不到它'] as const;

// Neutral colours that follow the system's light or dark; the page's 网页 tab draws its own state in the chosen theme
// instead, seeing the pf-preview-error marker (renderer WebTab.tsx).
const pageStyle = `:root{color-scheme:light dark;--bg:#f6f7f8;--fg:#1f2328;--muted:#5b636e;--line:#d6dadf;--button:#fff;font:15px/1.6 system-ui,sans-serif}
@media (prefers-color-scheme: dark){:root{--bg:#16181b;--fg:#e6e8eb;--muted:#9aa3ad;--line:#353a40;--button:#22262a}}
body{background:var(--bg);color:var(--fg);max-width:38rem;margin:12vh auto;padding:0 20px}h1{font-size:1.25rem;margin:0 0 .5rem}
p,li{color:var(--muted)}h2{font-size:.95rem;margin:1.25rem 0 .25rem}a{color:inherit}ul{padding-left:1.25rem}
.actions{display:flex;gap:.5rem;margin-top:1.5rem}.actions a{border:1px solid var(--line);background:var(--button);border-radius:6px;padding:.3rem .9rem;text-decoration:none}`;

/** A small page in the host's words: the title, its lines, the usual causes, links and buttons; marked as the host's. */
export function page(res: ServerResponse, status: number, title: string, lines: string[], parts: PageParts = {}): void {
  const { reasons = [], list, actions = [], refresh } = parts;
  const links = (items: Link[]) => `<ul>${items.map(link => `<li><a href="${escape(link.href)}">${escape(link.text)}</a></li>`).join('')}</ul>`;
  const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="pf-preview-error" content="${status}">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}
<title>${escape(title)}</title><style>${pageStyle}</style></head><body><h1>${escape(title)}</h1>
${lines.map(line => `<p>${escape(line)}</p>`).join('\n')}${reasons.length ? `\n<h2>常见原因</h2><ul>${reasons.map(reason => `<li>${escape(reason)}</li>`).join('')}</ul>` : ''}${list ? `\n<p>${escape(list.title)}</p>${list.links.length ? links(list.links) : ''}` : ''}${actions.length ? `\n<p class="actions">${actions.map(link => `<a href="${escape(link.href)}">${escape(link.text)}</a>`).join('')}</p>` : ''}
</body></html>\n`;
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
