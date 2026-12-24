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
  cwd?: string; heavy?: boolean; expect?: 'pass' | 'fail';
} | { phase: 'end'; id: string; exit: number };

type Pending = Omit<Evidence, 'ended' | 'sha256' | 'exit'>;
export function commands(options: ToolOptions) {
  const { guard, root, hub } = options;
  const pending = new Map<string, Pending>();
  function release(key: string) {
    pending.delete(key);
    guard.slots.release('heavy', key);
  }
  function cleanup(session: string) {
    for (const [key, row] of pending) if (row.session === session) release(key);
  }
  async function command(input: CommandInput, p: ToolPrincipal, signal?: AbortSignal) {
    const run = activeStep(options, p);
    const dir = capsuleDir(root, run.wi);
    const key = (id: string) => `${hub}/${run.wi}/${id}`;
    if (input.phase === 'begin') {
      const { repo, label, unit, expect, argv, heavy } = input;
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
      try {
        if (heavy) await guard.slots.acquire('heavy', key(id), signal);
        if (!pending.has(key(id))) throw new Error('Step ended');
        row.heads = await heads(run, cwd);
        if (!pending.has(key(id))) throw new Error('Step ended');
        row.started = new Date().toISOString();
        return { id, log, cwd, path: join(dir, log) };
      } catch (error) { release(key(id)); throw error; }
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
