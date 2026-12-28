import { lstat, realpath } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { contains } from '@polyforge/kernel';

// Only the preview origin serves these: on the host origin such a page would reach the host page's window and /api.

export const filesPrefix = '/files/';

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

export const contentType = (name: string) => contentTypes[extname(name).toLowerCase()] ?? 'application/octet-stream';

export type WwwOptions = {
  workspaces: () => readonly { path: string }[] | undefined;
};

type Found = { kind: 'file'; path: string; size: number } | { kind: 'slash' } | { kind: 'missing' } | { kind: 'shared'; name: string };

export function createWww({ workspaces }: WwwOptions) {
  async function find(pathname: string): Promise<Found> {
    const missing: Found = { kind: 'missing' };
    const raw = pathname.slice(filesPrefix.length).split('/');
    let names: string[];
    try { names = raw.map(part => decodeURIComponent(part)); } catch { return missing; }
    const [name, ...rest] = names;
    const [workspace, another] = (workspaces() ?? []).filter(entry => basename(entry.path) === name);
    if (another) return { kind: 'shared', name };
    if (!workspace || !validName(name)) return missing;
    if (!rest.length) return { kind: 'slash' };
    const folder = rest.at(-1) === '';
    if (folder) rest.pop();
    if (!rest.every(validName)) return missing;
    try {
      const root = join(await realpath(workspace.path), 'www');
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
