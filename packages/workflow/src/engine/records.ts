import { appendFileSync, existsSync, readFileSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { PfError, write } from '@polyforge/kernel';
import type { LaneStep } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import type { Run } from '../model/run.ts';

export type VersionMark = { version?: string; extra?: Record<string, unknown> };
export type Stamp = { step: string; round: number; session?: string; version?: string };
export type Evidence = Stamp & {
  id: string; label?: string; unit?: string; expect?: 'pass' | 'fail'; repo?: string; passed?: boolean;
  synthetic?: true;
  argv: string[]; cwd: string; exit: number; started: string; ended: string; log: string; sha256: string;
};
export type HandoffInput = { status: 'done' | 'ask' | 'fail'; body: string };
export type Handoff = Stamp & HandoffInput & { header: Record<string, string>; at: string };

// Older hosts read heads on every record; delete once older hosts are retired.
const defaultMark = { heads: {} };

export function append(file: string, value: unknown) {
  if (existsSync(file)) {
    const data = readFileSync(file);
    const size = data.lastIndexOf(10) + 1;
    if (size < data.length) truncateSync(file, size);
  }
  appendFileSync(file, JSON.stringify(value) + '\n', { flush: true });
}

export function rows<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
}

export function replaceRows<T>(file: string, list: readonly T[]) {
  const text = list.map(row => `${JSON.stringify(row)}\n`).join('');
  write(file, Buffer.from(text), 0o644);
}

export function evidence(dir: string, filter: { step?: string; label?: string } = {}) {
  return rows<Evidence>(join(dir, 'evidence.jsonl')).filter(e =>
    (!filter.step || e.step === filter.step) && (!filter.label || e.label === filter.label));
}

// Delete when no running items still carry old evidence without passed.
export const passed = (e: Evidence) => e.passed ?? (e.expect === 'fail' ? e.exit !== 0 : e.exit === 0);

export function handoffs(dir: string) { return rows<Handoff>(join(dir, 'handoffs.jsonl')); }

export function stamp(run: Run, mark: VersionMark = {}): Stamp {
  const { version, extra } = mark;
  return { step: run.step, round: run.round, session: run.session, ...defaultMark, ...extra, ...(version !== undefined && { version }) };
}

const invalid = (message: string) => new PfError(ERROR_CODES.ErrDaemonBadInput, message);

export function checkHandoff({ status, body }: HandoffInput, fields: Record<string, unknown> = {}, rules?: LaneStep['fields']) {
  if (!['done', 'fail', 'ask'].includes(status) || typeof body !== 'string' || !body.trim()) throw invalid('Invalid status or empty handoff');
  const header: Record<string, string> = {};
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw invalid('Invalid handoff header');
  for (const [name, value] of Object.entries(fields)) {
    const line = String(value).trim();
    if (!/^[\w-]+$/.test(name) || !['string', 'number', 'boolean'].includes(typeof value) || !line || /[\r\n]/.test(line)) throw invalid('Invalid handoff header');
    header[name] = line;
  }
  for (const [name, rule] of Object.entries(rules ?? {})) {
    if (rule.in && header[name] !== undefined && !rule.in.includes(header[name])) throw invalid(`Invalid ${name}`);
  }
  return header;
}

export function validateHandoff(input: HandoffInput, rules?: LaneStep['fields']) {
  checkHandoff(input);
  const fields: Record<string, string> = {};
  const lines = input.body.split(/\r?\n/);
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end < 0) throw invalid('Unterminated handoff header');
    for (const line of lines.slice(1, end)) {
      const m = /^([\w-]+):\s*(.+)$/.exec(line);
      if (!m || Object.hasOwn(fields, m[1])) throw invalid('Invalid handoff header');
      fields[m[1]] = m[2];
    }
  }
  return checkHandoff(input, fields, rules);
}

export function handoff(dir: string, run: Run, mark: VersionMark, { status, body }: HandoffInput, header: Record<string, string>) {
  const row: Handoff = { ...stamp(run, mark), at: new Date().toISOString(), status, header, body };
  append(join(dir, 'handoffs.jsonl'), row);
  writeHandoffs(dir);
  return row;
}

export function writeHandoffs(dir: string) {
  const text = handoffs(dir).map(({ step, round, status, session, at, header, body }) => {
    const fields = session ? [] : Object.entries(header).map(([name, value]) => `${name}: ${value}\n`);
    return `## ${step}@${round} ${status} · ${session ?? '脚本'} · ${at}\n\n${fields.length ? `---\n${fields.join('')}---\n` : ''}${body}\n\n`;
  });
  write(join(dir, 'handoff.md'), Buffer.from(text.join('')), 0o644);
}
