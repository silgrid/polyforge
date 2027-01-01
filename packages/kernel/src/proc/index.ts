import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export interface StatFields {
  state: string;
  ppid: string;
  pgrp: string;
  start: string;
}

export function parseProcStat(text: string): StatFields | null {
  const idx = text.lastIndexOf(')');
  if (idx < 0) return null;
  const fields = text.slice(idx + 2).split(/[ \t\n\v\f\r]+/).filter((f) => f !== '');
  if (fields.length < 20) return null;
  return { state: fields[0]!, ppid: fields[1]!, pgrp: fields[2]!, start: fields[19]! };
}

export function processStart(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'linux') {
    try {
      const parsed = parseProcStat(readFileSync(`/proc/${pid}/stat`, 'latin1'));
      return parsed && parsed.state !== 'Z' && /^\d+$/.test(parsed.start) ? parsed.start : undefined;
    } catch {
      return undefined;
    }
  }
  const ran = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { LC_ALL: 'C' },
    timeout: 5000,
  });
  const text = ran.status === 0 ? ran.stdout.trim() : '';
  return text || undefined;
}
