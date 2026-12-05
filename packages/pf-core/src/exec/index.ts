// @polyforge/pf-core/exec — the process-start helpers every package shares (polyforge#286 dev.30 M3): Go's
// exec.LookPath over a PATH value, synchronous and asynchronous; the environment as Go's KEY=VALUE list and back;
// and Go's words for a start that failed. Node built-ins only, so the leaf packages (harness) can import it.
//
// One lookup rule everywhere: a name with a slash is checked as it is; a bare name is searched in PATH's
// absolute directories in order (a relative or empty entry never resolves one — Go 1.19's ErrDot), and the
// first executable regular file wins. Executable = a regular file (links followed) that access(2) grants X_OK.

import { accessSync, constants, statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

/** An executable regular file at p (links followed). */
export function isExecutableSync(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** isExecutableSync on fs/promises. */
export async function isExecutable(p: string): Promise<boolean> {
  try {
    if (!(await stat(p)).isFile()) return false;
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The candidates file names on the PATH value path: itself when it has a slash, else one per absolute entry. */
function candidates(file: string, path: string): string[] {
  if (file.includes('/')) return [file];
  return path.split(delimiter).filter((dir) => isAbsolute(dir)).map((dir) => join(dir, file));
}

/** Go exec.LookPath over the PATH value path (see the header); null = not found. */
export function lookPathSync(file: string, path: string): string | null {
  return candidates(file, path).find(isExecutableSync) ?? null;
}

/** lookPathSync, asynchronously. */
export async function lookPath(file: string, path: string): Promise<string | null> {
  for (const p of candidates(file, path)) if (await isExecutable(p)) return p;
  return null;
}

/** The environment as Go's os.Environ() list (an undefined value is left out). */
export function environ(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out.push(`${k}=${v}`);
  return out;
}

/**
 * A Go KEY=VALUE list as node's env object, a later duplicate winning as os/exec reads it. An entry without a
 * key (no '=' or a leading one) is dropped: os/exec would pass it on, node cannot.
 */
export function envObject(list: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of list) {
    const i = kv.indexOf('=');
    if (i <= 0) continue;
    out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

/**
 * Go os/exec's text for a start of file that failed with err: a missing path is fork/exec's ENOENT, a bare name
 * exec's not-found, a denied one EACCES; any other error its own message.
 */
export function startErrorText(file: string, err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT') return file.includes('/') ? `fork/exec ${file}: no such file or directory` : `exec: ${JSON.stringify(file)}: executable file not found in $PATH`;
  if (code === 'EACCES') return `fork/exec ${file}: permission denied`;
  return err instanceof Error ? err.message : String(err);
}
