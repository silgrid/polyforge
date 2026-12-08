// hostconfig.ts — this host's values for a declared environment: where it deploys to (the variables) and the keys
// (the credentials), one file each under <config-dir>/envs/: <project>.<env>.vars and <project>.<env>.credentials.
// Each is a JSON object of NAME → value, mode 0600, owned by this user, and written only by `pf ops envs set` and
// `pf ops envs credential set`. A file another user could read is refused rather than read: its values may already
// have leaked, and a deploy must not run on them. Neither file is in the repository, on the AIHub or in a migration
// package.

import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { envNameRe } from '@polyforge/pf-core/workflow';

export type ValueKind = 'vars' | 'credentials';

/** A value's name (the declaration's rule). */
export const valueNameRe = /^[A-Z][A-Z0-9_]{1,63}$/;
const projectRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** The most bytes one value carries (a certificate fits). */
export const MaxValueBytes = 16384;
const maxValues = 100;

/** The directory of the host's environment values. */
export function hostValuesDir(configDir: string): string {
  return join(configDir, 'envs');
}

/** Refuses a project or environment name a file name cannot carry safely. */
export function checkTarget(project: string, env: string): void {
  if (!projectRe.test(project) || project.endsWith('.git')) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `project ${JSON.stringify(project)} is no project name`);
  if (!envNameRe.test(env)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `environment ${JSON.stringify(env)} wants ${envNameRe.source}`);
}

export function hostValuesPath(configDir: string, project: string, env: string, kind: ValueKind): string {
  checkTarget(project, env);
  return join(hostValuesDir(configDir), `${project}.${env}.${kind}`);
}

/** The values of one file ({} when it does not exist); throws when it is readable by others or malformed. */
export async function readHostValues(configDir: string, project: string, env: string, kind: ValueKind): Promise<Record<string, string>> {
  const path = hostValuesPath(configDir, project, env, kind);
  let st;
  try {
    st = await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  if (!st.isFile()) throw new PfError(ERROR_CODES.ErrDaemonConflict, `${path} is not a regular file: remove it and set the values again`);
  if ((st.mode & 0o077) !== 0 || (process.getuid !== undefined && st.uid !== process.getuid())) {
    throw new PfError(ERROR_CODES.ErrDaemonConflict, `${path} is readable by others (mode ${(st.mode & 0o777).toString(8)}) or not this user's: refused; chmod 600 it, and if others could read it, replace the values it holds`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new PfError(ERROR_CODES.ErrDaemonConflict, `${path} is not a JSON object of NAME → value: fix or remove it`);
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) throw new PfError(ERROR_CODES.ErrDaemonConflict, `${path} is not a JSON object of NAME → value: fix or remove it`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(doc as Record<string, unknown>)) {
    // the message names the key only: a value never leaves the file through an error
    if (!valueNameRe.test(k) || typeof v !== 'string') throw new PfError(ERROR_CODES.ErrDaemonConflict, `${path}: the entry ${JSON.stringify(k.slice(0, 64))} is not NAME → string: fix or remove it`);
    out[k] = v;
  }
  return out;
}

/** Sets one value ('' removes it), the file rewritten whole at 0600. */
export async function setHostValue(configDir: string, project: string, env: string, kind: ValueKind, name: string, value: string): Promise<void> {
  if (!valueNameRe.test(name)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${JSON.stringify(name)} wants ${valueNameRe.source}`);
  if (Buffer.byteLength(value, 'utf8') > MaxValueBytes || value.includes('\0')) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${name}: a value is at most ${MaxValueBytes} bytes and carries no NUL`);
  const values = await readHostValues(configDir, project, env, kind);
  if (value === '') delete values[name];
  else values[name] = value;
  if (Object.keys(values).length > maxValues) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${project}.${env}: at most ${maxValues} ${kind}`);
  await mkdir(hostValuesDir(configDir), { recursive: true, mode: 0o700 });
  const sorted = Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  await writeAsync(hostValuesPath(configDir, project, env, kind), Buffer.from(JSON.stringify(sorted, null, 2) + '\n'), 0o600);
}
