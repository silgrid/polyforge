import { closeSync, createReadStream, mkdirSync, openSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { append, stamp, type Evidence } from './records.ts';
import { frozenLane, heads } from './snapshot.ts';
import { activeStep } from './step.ts';
import { capsuleDir } from '../guard/index.ts';
import type { ToolPrincipal, ToolOptions } from './index.ts';

export type CommandInput = {
  phase: 'begin'; argv: string[]; label?: string; unit?: string; repo?: string;
  cwd?: string; heavy?: boolean; exclusive?: boolean; expect?: 'pass' | 'fail';
  /** How long the command may wait for its turn, in ms; then the answer carries `waiting` and nothing is held. */
  wait?: number;
} | { phase: 'end'; id: string; exit: number };

type Pending = Omit<Evidence, 'ended' | 'sha256' | 'exit'>;
export function commands(options: ToolOptions) {
  const { guard, root, hub } = options;
  const pending = new Map<string, Pending>();
  function release(key: string) {
    pending.delete(key);
    guard.slots.release('heavy', key);
    guard.slots.gate.release(key);
  }
  function cleanup(session: string) {
    for (const [key, row] of pending) if (row.session === session) release(key);
  }
  async function command(input: CommandInput, p: ToolPrincipal, signal?: AbortSignal) {
    const run = activeStep(options, p);
    const dir = capsuleDir(root, run.wi);
    const key = (id: string) => `${hub}/${run.wi}/${id}`;
    if (input.phase === 'begin') {
      const { repo, label, unit, expect, argv, heavy, exclusive = false, wait } = input;
      if (!Array.isArray(argv) || !argv[0] || !argv.every(a => typeof a === 'string')) throw new Error('Command required');
      if (expect && !['pass', 'fail'].includes(expect)) throw new Error('Invalid expectation');
      const target = frozenLane(run.lane).repos.find(r => r.name === repo);
      if (repo && !target) throw new Error(`Unknown repository: ${repo}`);
      const cwd = target?.dir ?? input.cwd ?? dir;
      const logs = join(dir, 'artifacts/runs');
      mkdirSync(logs, { recursive: true });
      const n = readdirSync(logs).reduce((max, f) => Math.max(max, Number(/^(\d+)\.log$/.exec(f)?.[1] ?? 0)), 0) + 1;
      const id = String(n), log = `artifacts/runs/${n}.log`;
      closeSync(openSync(join(dir, log), 'wx'));
      const row = { id, log, cwd, argv, label, unit, expect, repo, ...stamp(run, {}), started: '' };
      pending.set(key(id), row);
      // The host ends a long wait itself: a caller that hung up instead could miss a turn granted in that moment.
      const late = new AbortController();
      const timer = wait ? setTimeout(() => late.abort(), wait) : undefined;
      const turn = signal ? AbortSignal.any([signal, late.signal]) : late.signal;
      let waiting = exclusive ? '还在等正在跑的测试收尾' : '还在等全套门禁';
      try {
        await guard.slots.gate.acquire(key(id), { who: `${typeof run.lane.slug === 'string' ? run.lane.slug : run.wi} ${run.step}`,
          command: argv.join(' ').slice(0, 200), exclusive, wi: run.wi }, turn);
        waiting = '还在等重任务名额';
        if (heavy) await guard.slots.acquire('heavy', key(id), turn);
        clearTimeout(timer);
        if (!pending.has(key(id))) throw new Error('Step ended');
        row.heads = await heads(run, cwd);
        if (!pending.has(key(id))) throw new Error('Step ended');
        signal?.throwIfAborted();
        row.started = new Date().toISOString();
        return { id, log, cwd, path: join(dir, log) };
      } catch (error) {
        release(key(id));
        if (late.signal.aborted && error === late.signal.reason) return { id, waiting };
        throw error;
      } finally { clearTimeout(timer); }
    }
    const row = pending.get(key(input.id));
    if (!row || row.session !== run.session) throw new Error('Unknown command');
    release(key(row.id));
    if (!Number.isInteger(input.exit)) throw new Error('Invalid command exit');
    const ended = new Date().toISOString();
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(dir, row.log))) hash.update(chunk);
    const result: Evidence = { ...row, ended, exit: input.exit, sha256: hash.digest('hex') };
    append(join(dir, 'evidence.jsonl'), result);
    return result;
  }
  return { command, cleanup };
}
