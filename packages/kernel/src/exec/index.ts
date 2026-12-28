// Node built-ins only, so the leaf packages (harness) can import it.
// One lookup rule everywhere: a name with a slash is checked as it is; a bare name is searched in PATH's absolute
// directories in order (a relative or empty entry never resolves one), and the first executable regular file wins,
// links followed.

import { accessSync, constants, statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

export function isExecutableSync(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function isExecutable(p: string): Promise<boolean> {
  try {
    if (!(await stat(p)).isFile()) return false;
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidates(file: string, path: string): string[] {
  if (file.includes('/')) return [file];
  return path.split(delimiter).filter((dir) => isAbsolute(dir)).map((dir) => join(dir, file));
}

/** `path` is a PATH value; null = not found. */
export function lookPathSync(file: string, path: string): string | null {
  return candidates(file, path).find(isExecutableSync) ?? null;
}

export async function lookPath(file: string, path: string): Promise<string | null> {
  for (const p of candidates(file, path)) if (await isExecutable(p)) return p;
  return null;
}

/** KEY=VALUE entries; an undefined value is left out. */
export function environ(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out.push(`${k}=${v}`);
  return out;
}

/** A later duplicate wins. An entry without a key (no '=' or a leading one) is dropped: node cannot pass it on. */
export function envObject(list: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of list) {
    const i = kv.indexOf('=');
    if (i <= 0) continue;
    out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

/** One wording for a missing path, a bare name not found and a denied file; any other error keeps its own message. */
export function startErrorText(file: string, err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT') return file.includes('/') ? `fork/exec ${file}: no such file or directory` : `exec: ${JSON.stringify(file)}: executable file not found in $PATH`;
  if (code === 'EACCES') return `fork/exec ${file}: permission denied`;
  return err instanceof Error ? err.message : String(err);
}
