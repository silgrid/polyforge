import { join } from 'node:path';
import { object as record } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { moveAside, readSmallFile, writeFileAtomic } from './state-file.ts';

const fileName = 'client-state.json';
export const maxClientStateRequestBytes = 128 * 1024;
const maxFileBytes = 256 * 1024;
const maxValueBytes = 64 * 1024;
const maxKeys = 64;
const maxDepth = 16;
const keyPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const readFailure = '无法读取主机保存的界面状态。';
const saveFailure = '无法保存主机的界面状态。';

function shallowEnough(value: unknown, depth: number): boolean {
  if (value === null || typeof value !== 'object') return true;
  return depth < maxDepth && Object.values(value).every(item => shallowEnough(item, depth + 1));
}

function refusal(value: unknown): PfError | undefined {
  if (value === null || !shallowEnough(value, 0)) return new PfError('HTTP-400', '界面状态的值无效。');
  if (Buffer.byteLength(JSON.stringify(value)) > maxValueBytes) return new PfError('HTTP-413', '界面状态的单个值过大。');
}

type Data = Record<string, unknown>;
type Stored = { values: Data; damaged: boolean };

function load(path: string): Stored {
  const file = readSmallFile(path, maxFileBytes);
  if (file.kind === 'missing') return { values: {}, damaged: false };
  if (file.kind === 'unopenable' || file.kind === 'not-file') throw new PfError('HTTP-503', readFailure);
  let data: Data | undefined;
  if (file.kind === 'file') {
    try { data = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes))); }
    catch {}
  }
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
}

export function createClientState(state: string) {
  const path = join(state, fileName);
  return {
    read(): Data {
      return { state: load(path).values };
    },
    /** Read, merge and rename must not yield: concurrent requests would interleave. */
    write(patch: Data): Data {
      const entries = Object.entries(patch);
      if (!entries.length) throw new PfError('HTTP-400', '请求未包含界面状态。');
      for (const [key, value] of entries) {
        if (!keyPattern.test(key)) throw new PfError('HTTP-400', '界面状态的键名无效。');
        const refused = value === null ? undefined : refusal(value);
        if (refused) throw refused;
      }
      const { values, damaged } = load(path);
      for (const [key, value] of entries) {
        if (value === null) delete values[key];
        else values[key] = value;
      }
      if (Object.keys(values).length > maxKeys) throw new PfError('HTTP-413', '界面状态的键过多。');
      const text = `${JSON.stringify(values)}\n`;
      if (Buffer.byteLength(text) > maxFileBytes) throw new PfError('HTTP-413', '界面状态过大。');
      try {
        if (damaged) moveAside(path);
        writeFileAtomic(path, text);
      } catch { throw new PfError('HTTP-503', saveFailure); }
      return { state: values };
    },
  };
}
