import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';

// The /app/ page keeps its UI state (theme, layout, panel widths …) here instead of in browser
// storage, so a desktop window with a memory-only profile gets it back after a restart.
// The service stores opaque JSON values per key; the page decides what each key means.
const fileName = 'client-state.json';
export const maxClientStateRequestBytes = 128 * 1024;
const maxFileBytes = 256 * 1024;
const maxValueBytes = 64 * 1024;
const maxKeys = 64;
const maxDepth = 16;
const keyPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const readFailure = '无法读取工作站保存的界面状态。';

function shallowEnough(value: unknown, depth: number): boolean {
  if (value === null || typeof value !== 'object') return true;
  return depth < maxDepth && Object.values(value).every(item => shallowEnough(item, depth + 1));
}

/** Why a stored or submitted value is refused, if it is. `null` is the delete marker, never a value. */
function refusal(value: unknown): HttpError | undefined {
  if (value === null || !shallowEnough(value, 0)) return new HttpError(400, '界面状态的值无效。');
  if (Buffer.byteLength(JSON.stringify(value)) > maxValueBytes) return new HttpError(413, '界面状态的单个值过大。');
}

type Stored = { values: Data; damaged: boolean };

// A file that is not valid as a whole is still read entry by entry, and `damaged` asks the
// next write to move it aside instead of overwriting it (see `write`).
function load(path: string): Stored {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { values: {}, damaged: false };
    throw new HttpError(503, readFailure);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new HttpError(503, readFailure);
    if (stat.size > maxFileBytes) return { values: {}, damaged: true };
    let data: Data | undefined;
    try { data = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)))); }
    catch { /* unreadable JSON */ }
    if (!data) return { values: {}, damaged: true };
    const values: Data = {};
    let kept = 0;
    let damaged = false;
    for (const [key, value] of Object.entries(data)) {
      if (keyPattern.test(key) && !refusal(value) && kept < maxKeys) {
        values[key] = value;
        kept++;
      } else damaged = true;
    }
    return { values, damaged };
  } finally { closeSync(fd); }
}

function save(state: string, path: string, text: string): void {
  const temp = join(state, `.${fileName}.${randomUUID()}`);
  let created = false;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    created = true;
    try {
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
  } catch {
    if (created) {
      try { rmSync(temp, { force: true }); } catch { /* preserve the write failure */ }
    }
    throw new HttpError(503, '无法保存工作站的界面状态。');
  }
}

export function createClientState(state: string) {
  const path = join(state, fileName);
  return {
    read(): Data {
      return { state: load(path).values };
    },
    /**
     * Merges `patch` key by key: a value replaces that key, `null` removes it, and every other
     * key keeps what another window saved. Read, merge and rename run without yielding, so
     * concurrent requests to this one service instance cannot interleave.
     */
    write(patch: Data): Data {
      const entries = Object.entries(patch);
      if (!entries.length) throw new HttpError(400, '请求未包含界面状态。');
      for (const [key, value] of entries) {
        if (!keyPattern.test(key)) throw new HttpError(400, '界面状态的键名无效。');
        const refused = value === null ? undefined : refusal(value);
        if (refused) throw refused;
      }
      const { values, damaged } = load(path);
      for (const [key, value] of entries) {
        if (value === null) delete values[key];
        else values[key] = value;
      }
      if (Object.keys(values).length > maxKeys) throw new HttpError(413, '界面状态的键过多。');
      const text = `${JSON.stringify(values)}\n`;
      if (Buffer.byteLength(text) > maxFileBytes) throw new HttpError(413, '界面状态过大。');
      if (damaged) {
        // Keep the damaged bytes for inspection; the valid entries carry over into the new file.
        try { renameSync(path, join(state, `${fileName}.damaged-${Date.now()}-${randomUUID().slice(0, 8)}`)); }
        catch { throw new HttpError(503, '无法保存工作站的界面状态。'); }
      }
      save(state, path, text);
      return { state: values };
    },
  };
}
