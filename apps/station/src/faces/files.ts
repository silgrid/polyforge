import { open } from 'node:fs/promises';
import { request, type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { pipeline, type Duplex } from 'node:stream';
import { pipeline as stream } from 'node:stream/promises';
import { pfConfigEnvironment } from '@polyforge/contract/host';
import { withUserBin } from '@polyforge/kernel';
import { sessionCookie } from '@polyforge/identity/host';
import {
  WorkspaceShell as Terminal, createPreview as previewService, createWww as staticFiles, files as service,
  contentType, frame, maxEditBytes, previewPort, type PreviewOptions, type Verdict,
} from '@polyforge/files';
import { nodeCompileCacheEnv } from '@polyforge/session/service';
import { HttpError, json, readJson, requestAborted } from '../http.ts';
import type { PageBindings, PageCall, PageHandler } from './page.ts';

export class WorkspaceShell extends Terminal {
  constructor(...[workspace, active, options]: ConstructorParameters<typeof Terminal>) {
    super(workspace, active, { ...options, environment(home, path) {
      const env: NodeJS.ProcessEnv = nodeCompileCacheEnv();
      for (const key of [...pfConfigEnvironment, 'IS_SANDBOX']) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
      }
      return { env, path: withUserBin({ PATH: path }, home).PATH! };
    } });
  }
}

export function serveFrame(req: IncomingMessage, res: ServerResponse, url: URL, home: URL): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
  const { body, type, headers } = frame(url.pathname, home);
  res.writeHead(200, { ...headers, 'content-type': type, 'content-length': Buffer.byteLength(body) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** RFC 6266 with the exact name in RFC 8187 UTF-8 (`filename*`); the quoted fallback keeps printable ASCII only. */
function contentDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/gu, '_');
  const exact = encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${exact}`;
}

export function download({ req, res, url, principal, verify }: Pick<PageCall, 'req' | 'res' | 'url' | 'principal' | 'verify'>,
  workspace: string, cwd: string) {
  const head = req.method === 'HEAD';
  return service.download(principal, {
    workspace, cwd, verify, head, query: url.search, range: req.headers.range, ifRange: req.headers['if-range']?.toString(),
    async send({ size, name, range, etag, modified }, chunks) {
      if (range === 'unsatisfiable') {
        res.setHeader('content-range', `bytes */${size}`);
        throw new HttpError(416, 'Requested range not satisfiable.');
      }
      const length = range ? range.end - range.start + 1 : size;
      res.writeHead(range ? 206 : 200, {
        'content-type': 'application/octet-stream', 'content-length': String(length), 'content-disposition': contentDisposition(name),
        'accept-ranges': 'bytes', etag, 'last-modified': modified,
        ...(range && { 'content-range': `bytes ${range.start}-${range.end}/${size}` }),
      });
      if (head || !length) res.end();
      else await stream(chunks, res);
    },
  }, requestAborted(res));
}

/** The body of a request, refused with 413 past `limit` bytes. */
async function readBody(req: IncomingMessage, limit: number, message: string): Promise<Buffer> {
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, message);
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, message);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function files(preview: ReturnType<typeof createPreview>, readRoot: (cwd: string) => string,
  writeRoot: (cwd: string) => string, filePlace: (id: string) => { cwd: string } | undefined,
  fileReadOnly: (cwd: string) => string | undefined): PageBindings {
  function directory(id: string) {
    const place = filePlace(id);
    if (!place) throw new HttpError(404, 'Session not found.');
    return place.cwd;
  }

  function writable({ params, verify, url }: PageCall) {
    const cwd = directory(params.id);
    function check() {
      const reason = fileReadOnly(cwd);
      if (reason) throw new HttpError(409, reason);
    }
    check();
    return { cwd, query: url.search, verify() { verify(); check(); } };
  }

  const transfer: PageHandler = call => {
    const cwd = directory(call.params.id);
    return download(call, readRoot(cwd), cwd);
  };
  const entry = (op: 'create' | 'rename' | 'delete'): PageHandler => async call => {
    const signal = requestAborted(call.res);
    const body = op === 'delete' ? undefined : await readJson(call.req, 16 * 1024);
    const target = writable(call);
    const result = await service.entry(call.principal, { ...target, workspace: writeRoot(target.cwd), op, body }, signal);
    json(call.res, result.status, result.body);
  };

  return {
    'GET /api/preview/ports': async ({ principal, url, origin, verify, res }) => {
      const result = await preview.list(principal, { origin, query: url.search }, requestAborted(res));
      verify();
      json(res, 200, result);
    },
    'PUT /api/sessions/{id}/file-text': async call => {
      const { req, res, principal } = call;
      try {
        const signal = requestAborted(res);
        const target = writable(call);
        const [type, ...parameters] = (req.headers['content-type'] ?? '').split(';').map(part => part.trim().toLowerCase());
        if (type !== 'text/plain' || parameters.some(parameter => parameter.startsWith('charset=') && parameter !== 'charset=utf-8')) {
          throw new HttpError(415, 'Expected text/plain in UTF-8.');
        }
        const precondition = req.headers['if-match'];
        if (precondition === undefined) throw new HttpError(428, 'Expected If-Match: the version from the file preview, or *.');
        const match = precondition === '*' ? '*' : /^"([0-9a-f]{64})"$/.exec(precondition)?.[1];
        if (!match) throw new HttpError(400, 'Expected If-Match: the version from the file preview, or *.');
        const text = await readBody(req, maxEditBytes, 'Editing is limited to 256 KiB.');
        json(res, 200, await service.save(principal, { ...target, workspace: writeRoot(target.cwd), text, match }, signal));
      } catch (error) {
        if (!req.complete && !res.destroyed) res.setHeader('connection', 'close');
        throw error;
      }
    },
    'GET /api/sessions/{id}/file-download': transfer,
    'HEAD /api/sessions/{id}/file-download': transfer,
    'POST /api/sessions/{id}/file-entry': entry('create'),
    'PATCH /api/sessions/{id}/file-entry': entry('rename'),
    'DELETE /api/sessions/{id}/file-entry': entry('delete'),
  };
}

export function createWww(options: Parameters<typeof staticFiles>[0]) {
  const { find } = staticFiles(options);
  /** A static file request the preview origin's gate admitted (`home`: its host origin). */
  async function serve(req: IncomingMessage, res: ServerResponse, url: URL, home: URL): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      return page(res, 405, '只能读取', ['静态文件只读。']);
    }
    const found = await find(url.pathname);
    if (found.kind === 'slash') {
      res.writeHead(308, { location: `${url.pathname}/${url.search}` }).end();
      return;
    }
    if (found.kind === 'missing') return notFound(res, home);
    const file = await open(found.path, 'r').catch(() => undefined);
    if (!file) return notFound(res, home);
    res.writeHead(200, { 'content-type': contentType(found.path), 'content-length': found.size });
    if (req.method === 'HEAD') {
      await file.close();
      res.end();
      return;
    }
    await stream(file.createReadStream(), res).catch(() => res.destroy());
  }

  /** The host origin's static file address: the same path on its preview origin, or why there is none. */
  function redirect(req: IncomingMessage, res: ServerResponse, url: URL, preview: URL | undefined): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      return page(res, 405, '只能读取', ['静态文件只读。']);
    }
    if (!preview) {
      return page(res, 404, '这台主机没有预览地址', ['静态文件只在主机的预览地址上提供，以免网页与主机页面同源。这台主机没有配置预览地址。'],
        { actions: [{ href: '/app/', text: '返回主机' }] });
    }
    res.writeHead(302, { location: `${preview.origin}${url.pathname}${url.search}` }).end();
  }

  /** The preview origin's refusal for the login: the host page to log in at is the host origin's. */
  function refusePage(res: ServerResponse, status: 401 | 403, home: URL): void {
    if (status === 401) {
      return page(res, 401, '请先登录主机', ['静态文件只对已登录主机的浏览器开放。请先打开主机页面登录，再回到这个链接。'],
        { actions: [{ href: `${home.origin}/app/`, text: '打开主机页面' }] });
    }
    page(res, 403, '请求来源不被允许', ['静态文件链接只能从主机页面打开，或直接输入到地址栏。']);
  }

  function notFound(res: ServerResponse, home: URL): void {
    page(res, 404, '找不到这个文件', ['地址的格式是 /files/<工作空间>/<路径>，文件在该工作空间的 www/ 目录里；目录打开其中的 index.html。'],
      { actions: [{ href: `${home.origin}/app/`, text: '返回主机' }] });
  }

  return { serve, redirect, refusePage };
}

export function createPreview(options: PreviewOptions) {
  const { check, ports, list } = previewService(options);
  /** Open WebSocket tunnels and forwarded requests: the station's close ends them (closeAllConnections misses tunnels). */
  const open = new Set<{ destroy(): void }>();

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

  function close(): void {
    for (const item of open) item.destroy();
    open.clear();
  }

  return { check, ports, serve, upgrade, refusePage, list, close };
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
export function rawReply(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return;
  const body = Buffer.from(`${message}\n`);
  socket.end(`HTTP/1.1 ${status} ${statusText[status] ?? 'Error'}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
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
function page(res: ServerResponse, status: number, title: string, lines: string[], parts: PageParts = {}): void {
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
