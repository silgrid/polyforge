// This host's values for a declared environment, under <config-dir>/envs/: <project>.<env>.vars and
// <project>.<env>.credentials, each a JSON object of NAME → value at mode 0600. Neither file is ever in the repository, on
// the AIHub or in a migration package.

import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync, PfError } from '@polyforge/kernel';
import { ERROR_CODES } from '../../../contract/index.ts';
import { envNameRe } from '../../../contract/index.ts';

export type ValueKind = 'vars' | 'credentials';

/** Must match the declaration's rule. */
export const valueNameRe = /^[A-Z][A-Z0-9_]{1,63}$/;
const projectRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** A certificate fits. */
export const MaxValueBytes = 16384;

export function hostValuesDir(configDir: string): string {
  return join(configDir, 'envs');
}

/** Refuses a project or environment name a file name cannot carry safely. */
export function hostValuesPath(configDir: string, project: string, env: string, kind: ValueKind): string {
  if (!projectRe.test(project) || project.endsWith('.git')) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `project ${JSON.stringify(project)} is no project name`);
  if (!envNameRe.test(env)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `environment ${JSON.stringify(env)} wants ${envNameRe.source}`);
  return join(hostValuesDir(configDir), `${project}.${env}.${kind}`);
}

/** {} when the file does not exist; throws when it is malformed. */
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

/** '' removes the value; the file is rewritten whole at 0600. */
export async function setHostValue(configDir: string, project: string, env: string, kind: ValueKind, name: string, value: string): Promise<void> {
  if (!valueNameRe.test(name)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${JSON.stringify(name)} wants ${valueNameRe.source}`);
  if (Buffer.byteLength(value, 'utf8') > MaxValueBytes || value.includes('\0')) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${name}: a value is at most ${MaxValueBytes} bytes and carries no NUL`);
  const values = await readHostValues(configDir, project, env, kind);
  if (value === '') delete values[name];
  else values[name] = value;
  await mkdir(hostValuesDir(configDir), { recursive: true, mode: 0o700 });
  const sorted = Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  await writeAsync(hostValuesPath(configDir, project, env, kind), Buffer.from(JSON.stringify(sorted, null, 2) + '\n'), 0o600);
}
