import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { scriptOf, type ScriptProgress, type ScriptRecordLog, type ScriptRecordView } from '@polyforge/contract';
import { lastRound, type LedgerEntry, type Run } from '../model/run.ts';
import { evidence, passed, type Evidence } from './records.ts';

type ScriptStart = { id: string; log: string };

export const SCRIPT_LOG_TAIL_BYTES = 8192;
export const SCRIPT_LOG_TAIL_LINES = 20;

export function formatLogTail(tail: Buffer, byBytes: boolean): { output: string; truncated: boolean } {
  const text = tail.toString().replace(/^\uFFFD+/, '').trimEnd();
  if (!text) return { output: '', truncated: byBytes };
  const lines = text.split('\n');
  return {
    output: lines.slice(-SCRIPT_LOG_TAIL_LINES).join('\n'),
    truncated: byBytes || lines.length > SCRIPT_LOG_TAIL_LINES,
  };
}

export function readLogTail(file: string): { output: string; truncated: boolean } {
  if (!existsSync(file)) return { output: '', truncated: false };
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size <= 0) return { output: '', truncated: false };
    const start = Math.max(0, size - SCRIPT_LOG_TAIL_BYTES);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const got = readSync(fd, buffer, offset, length - offset, start + offset);
      if (got <= 0) break;
      offset += got;
    }
    return formatLogTail(buffer.subarray(0, offset), start > 0);
  } finally {
    closeSync(fd);
  }
}

function isScriptStep(run: Run, step: string): boolean {
  const spec = run.lane.header.steps.find(({ id }) => id === step);
  return Boolean(spec && scriptOf(spec));
}

function readLaunched(dir: string, step: string, round: number): ScriptStart | undefined {
  const file = join(dir, 'scripts', `${step}@${round}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as ScriptStart;
}

function toRecordView(row: Evidence): ScriptRecordView {
  const durationMs = Math.max(0, Date.parse(row.ended) - Date.parse(row.started));
  return {
    id: row.id,
    ...(row.label !== undefined && { label: row.label }),
    ...(row.unit !== undefined && { unit: row.unit }),
    argv: row.argv,
    exit: row.exit,
    passed: passed(row),
    started: row.started,
    ended: row.ended,
    durationMs: Number.isFinite(durationMs) ? durationMs : 0,
    log: row.log,
  };
}

export function readScriptProgress(
  dir: string,
  run: Run,
  ledger: readonly LedgerEntry[],
  step: string,
  round?: number,
): ScriptProgress | undefined {
  if (!isScriptStep(run, step)) return undefined;
  const turn = round ?? lastRound(run.wi, ledger, id => id === step);
  if (turn <= 0) return { step, round: 0, running: false, output: '', truncated: false, records: [] };
  const launched = readLaunched(dir, step, turn);
  const running = run.tool === 'script' && run.step === step && run.round === turn;
  const tail = launched?.log ? readLogTail(join(dir, launched.log)) : { output: '', truncated: false };
  const records = evidence(dir, { step })
    .filter(row => row.round === turn && row.id !== launched?.id)
    .map(toRecordView);
  return {
    step,
    round: turn,
    running,
    ...(launched?.log && { log: launched.log }),
    output: tail.output,
    truncated: tail.truncated,
    records,
  };
}

export function readScriptRecordLog(
  dir: string,
  run: Run,
  ledger: readonly LedgerEntry[],
  { step, recordId, round }: { step: string; recordId: string; round?: number },
): ScriptRecordLog | undefined {
  if (!isScriptStep(run, step)) return undefined;
  const turn = round ?? lastRound(run.wi, ledger, id => id === step);
  if (turn <= 0) return undefined;
  const launched = readLaunched(dir, step, turn);
  const row = evidence(dir, { step }).find(item => item.round === turn && item.id === recordId && item.id !== launched?.id);
  if (!row) return undefined;
  const tail = readLogTail(join(dir, row.log));
  return { id: row.id, log: row.log, output: tail.output, truncated: tail.truncated };
}
