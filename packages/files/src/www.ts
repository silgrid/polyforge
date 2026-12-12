import { lstat, open, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { contains } from '../../../apps/workstation/service/config.ts';
import { page } from './preview.ts';

// 静态文件: `/files/<workspace>/<path>` serves a file of that workspace's www/ folder, where a session puts the pages it
// makes for the browser (reports, prototypes, charts). <workspace> is the registered workspace's folder name. Only the
// preview origin serves them (origins.ts), so such a page is of another origin than the host page and reaches neither
// its window nor /api; the host origin redirects there. Read-only: a folder answers its index.html and is never listed,
// and a path that leaves www/ — a dot segment, an encoded separator, a symlink pointing out, a www/ that is a symlink
// itself — is 404, as is a dot-name (a .env beside the page stays unseen).
//
// Step agents: no. The preview origin's gate admits the host login only (station.ts previewOriginRefusal), which no
// step holds; a step reads the files on disk anyway. Nothing here reads or names a credential.

export const filesPrefix = '/files/';

/** Whether a request path is a static file address (dot segments resolved by the URL parser before). */
export const isFilesPath = (path: string) => path === '/files' || path.startsWith(filesPrefix);

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.map': 'application/json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.xml': 'application/xml', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.wasm': 'application/wasm', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.ogg': 'audio/ogg',
};

/** A file's Content-Type by its extension; anything unknown is bytes for the browser to save. */
export const contentType = (name: string) => types[extname(name).toLowerCase()] ?? 'application/octet-stream';

export type WwwOptions = {
  /** The registered workspaces (workspaces.ts registered); undefined while the registry is damaged. */
  workspaces: () => readonly { path: string }[] | undefined;
};

type Found = { kind: 'file'; path: string; size: number } | { kind: 'slash' } | { kind: 'missing' };

export function createWww({ workspaces }: WwwOptions) {
  /** The registered workspace whose folder is named `name`; none when no single one is. */
  function workspaceNamed(name: string): string | undefined {
    const hits = (workspaces() ?? []).filter(entry => basename(entry.path) === name);
    return hits.length === 1 ? hits[0].path : undefined;
  }

  /** What a static file path names, checked against the disk (see the module comment). */
  async function find(pathname: string): Promise<Found> {
    const missing: Found = { kind: 'missing' };
    const raw = pathname.slice(filesPrefix.length).split('/');
    let names: string[];
    try { names = raw.map(part => decodeURIComponent(part)); } catch { return missing; }
    const [name, ...rest] = names;
    if (!name || !rest.length) return name && names.length === 1 && validName(name) && workspaceNamed(name) ? { kind: 'slash' } : missing;
    const folder = rest.at(-1) === '';
    if (folder) rest.pop();
    if (!validName(name) || !rest.every(validName)) return missing;
    const workspace = workspaceNamed(name);
    if (!workspace) return missing;
    try {
      const root = join(await realpath(workspace), 'www');
      if (!(await lstat(root)).isDirectory()) return missing;
      let target = await realpath(join(root, ...rest));
      if (!contains(root, target)) return missing;
      let found = await lstat(target);
      if (found.isDirectory()) {
        if (!folder) return { kind: 'slash' };
        target = await realpath(join(target, 'index.html'));
        if (!contains(root, target)) return missing;
        found = await lstat(target);
      } else if (folder) return missing;
      return found.isFile() ? { kind: 'file', path: target, size: found.size } : missing;
    } catch {
      return missing;
    }
  }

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
    await pipeline(file.createReadStream(), res).catch(() => res.destroy());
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

/** One decoded path name the static files take: not empty, not a dot-name, no separator or NUL. */
const validName = (name: string) => name !== '' && !name.startsWith('.') && !/[/\\\0]/.test(name);
