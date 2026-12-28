import { lstat, realpath } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { contains } from '@polyforge/kernel';

// `/files/<workspace>/<path>` serves a file of that workspace's www/ folder, where a session puts the pages it makes
// for the browser; <workspace> is the registered workspace's folder name. Only the preview origin serves them, so such
// a page reaches neither the host page's window nor /api; the host origin redirects there. Read-only: a folder answers
// its index.html and is never listed. A path that leaves www/ (a dot segment, an encoded separator, a symlink pointing
// out, a www/ that is a symlink itself) is 404, as is a dot-name: a .env beside the page stays unseen.

export const filesPrefix = '/files/';

/** The URL parser has resolved the dot segments before. */
export const isFilesPath = (path: string) => path === '/files' || path.startsWith(filesPrefix);

export const contentTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.map': 'application/json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.xml': 'application/xml', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.wasm': 'application/wasm', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.ogg': 'audio/ogg',
};

/** Anything unknown is bytes for the browser to save. */
export const contentType = (name: string) => contentTypes[extname(name).toLowerCase()] ?? 'application/octet-stream';

export type WwwOptions = {
  /** Undefined while the registry is damaged. */
  workspaces: () => readonly { path: string }[] | undefined;
};

type Found = { kind: 'file'; path: string; size: number } | { kind: 'slash' } | { kind: 'missing' };

export function createWww({ workspaces }: WwwOptions) {
  /** None when several share the name. */
  function workspaceNamed(name: string): string | undefined {
    const hits = (workspaces() ?? []).filter(entry => basename(entry.path) === name);
    return hits.length === 1 ? hits[0].path : undefined;
  }

  /** Checked against the disk, by the rules above. */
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

  return { find };
}

const validName = (name: string) => name !== '' && !name.startsWith('.') && !/[/\\\0]/.test(name);
