import { join } from 'node:path';
import { object as record } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { readSmallFile, writeFileAtomic } from './state-file.ts';

const fileOf = (state: string) => join(state, 'session-sharing.json');

export function readPublicSessions(state: string): boolean {
  const file = readSmallFile(fileOf(state), 1024);
  if (file.kind === 'missing') return true;
  try { return file.kind === 'file' && record(JSON.parse(file.bytes.toString('utf8')))?.public === true; }
  catch { return false; }
}

export function savePublicSessions(state: string, shared: boolean) {
  try { writeFileAtomic(fileOf(state), `${JSON.stringify({ public: shared })}\n`); }
  catch { throw new PfError('HTTP-503', '无法保存「会话公开给队友」。'); }
}
