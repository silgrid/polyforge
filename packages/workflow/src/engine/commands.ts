import { closeSync, createReadStream, mkdirSync, openSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { append, stamp, type Evidence } from './records.ts';
import { activeStep, type RunOptions, type RunParts, type RunPrincipal } from './step.ts';
import type { Run } from '../model/run.ts';

export type BeginCommand = {
  argv: string[];
  label?: string;
  unit?: string;
  repo?: string;
  cwd?: string;
  heavy?: boolean;
  exclusive?: boolean;
  expect?: 'pass' | 'fail';
  wait?: number;
};

export type CommandInput = ({ phase: 'begin' } & BeginCommand) | { phase: 'end'; id: string; exit: number };

export function nextLog(dir: string) {
  const logs = join(dir, 'artifacts/runs');
  mkdirSync(logs, { recursive: true });
  const n = readdirSync(logs).reduce((max, f) => Math.max(max, Number(/^(\d+)\.log$/.exec(f)?.[1] ?? 0)), 0) + 1;
  const id = String(n);
  const log = `artifacts/runs/${n}.log`;
  closeSync(openSync(join(dir, log), 'wx'));
  return { id, log };
}

type Pending = { owner: string; row: Omit<Evidence, 'ended' | 'sha256' | 'exit' | 'passed'> };

export function commands(options: RunOptions, { dir: dirOf, stamp: markOf, place, label: labelOf, words }: RunParts) {
  const { guard, hub } = options;
  const pending = new Map<string, Pending>();
  const keyOf = (runId: string, id: string) => `${hub}/${runId}/${id}`;
  const running = (owner: string) => [...pending.values()].some(entry => entry.owner === owner);

  function release(key: string) {
    const entry = pending.get(key);
    pending.delete(key);
    guard.slots.release('heavy', key);
    guard.slots.gate.release(key);
    if (entry && !running(entry.owner)) options.onStepCommand?.(entry.owner, false);
  }

  function cleanup(owner: string) {
    for (const [key, entry] of pending) {
      if (entry.owner === owner) release(key);
    }
  }

  async function begin(run: Run, owner: string, input: BeginCommand, signal?: AbortSignal) {
    const dir = dirOf(run.wi);
    const { repo, label, unit, expect, argv, heavy, exclusive = false, wait } = input;
    if (!Array.isArray(argv) || !argv[0] || !argv.every(a => typeof a === 'string')) throw new Error('Command required');
    if (expect && !['pass', 'fail'].includes(expect)) throw new Error('Invalid expectation');
    const cwd = place?.(run, input) ?? (input.cwd ? resolve(dir, input.cwd) : dir);
    const { id, log } = nextLog(dir);
    const key = keyOf(run.wi, id);
    const row: Pending['row'] = {
      id, log, cwd, argv, label, unit, expect, repo, ...stamp(run), version: undefined, started: '',
    };
    const was = running(owner);
    pending.set(key, { owner, row });
    if (!was) options.onStepCommand?.(owner, true);
    const late = new AbortController();
    const timer = wait ? setTimeout(() => late.abort(), wait) : undefined;
    const turn = signal ? AbortSignal.any([signal, late.signal]) : late.signal;
    let waiting = exclusive ? words.waitBusy : words.waitExclusive;
    try {
      await guard.slots.gate.acquire(key, {
        who: `${labelOf?.(run) ?? run.wi} ${run.step}`,
        command: argv.join(' ').slice(0, 200),
        exclusive,
        wi: run.wi,
      }, turn);
      waiting = '还在等重任务名额';
      if (heavy) await guard.slots.acquire('heavy', key, turn);
      clearTimeout(timer);
      if (!pending.has(key)) throw new Error('Step ended');
      const mark = await markOf?.(run, cwd);
      if (!pending.has(key)) throw new Error('Step ended');
      signal?.throwIfAborted();
      Object.assign(row, stamp(run, mark), { started: new Date().toISOString() });
      return { id, log, cwd, path: join(dir, log) };
    } catch (error) {
      release(key);
      if (late.signal.aborted && error === late.signal.reason) return { id, waiting };
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function end(run: Run, owner: string, input: { id: string; exit: number }) {
    const dir = dirOf(run.wi);
    const key = keyOf(run.wi, input.id);
    const entry = pending.get(key);
    if (!entry || entry.owner !== owner) throw new Error('Unknown command');
    release(key);
    if (!Number.isInteger(input.exit)) throw new Error('Invalid command exit');
    const ended = new Date().toISOString();
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(dir, entry.row.log))) hash.update(chunk);
    const ok = entry.row.expect === 'fail' ? input.exit !== 0 : input.exit === 0;
    const result: Evidence = { ...entry.row, ended, exit: input.exit, passed: ok, sha256: hash.digest('hex') };
    append(join(dir, 'evidence.jsonl'), result);
    return result;
  }

  async function command(input: CommandInput, p: RunPrincipal, signal?: AbortSignal) {
    const run = activeStep(options, p);
    const owner = run.session!;
    if (input.phase === 'begin') return begin(run, owner, input, signal);
    return end(run, owner, input);
  }

  return { command, begin, end, cleanup, running };
}

export type Commands = ReturnType<typeof commands>;
