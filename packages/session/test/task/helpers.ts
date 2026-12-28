import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Manager, Store, type Config, type RunOutcome, type RunResult, type RunSpec, type Runner, type State, type Task, terminal,
} from '../../src/task/index.ts';

export type TestContext = { after: (fn: () => unknown) => void };

export async function tempDir(t: TestContext, prefix = 'E8-'): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

/** A thrown error is the run's err with an empty result. */
export function fakeRunner(fn: (signal: AbortSignal, spec: RunSpec, progress?: ((n: number) => void) | null) => Promise<Partial<RunResult> & { err?: Error | null }> | (Partial<RunResult> & { err?: Error | null })): Runner {
  return {
    async run(signal, spec, progress): Promise<RunOutcome> {
      const r = await fn(signal, spec, progress);
      return { result: { report: r.report ?? '', tokens: r.tokens ?? 0, tokenCapped: r.tokenCapped ?? false }, err: r.err ?? null };
    },
  };
}

export function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** Closed after the test. `terms`: every terminal record it stored. */
export async function newTestManager(t: TestContext, runner: Runner, cands: string[], extra: Partial<Config> = {}): Promise<{ m: Manager; terms: Task[]; ws: string[] }> {
  const data = await mkdtemp(join(tmpdir(), 'E8-'));
  const terms: Task[] = [];
  const ws: string[] = [];
  const store = new Store(data);
  const save = store.save.bind(store);
  store.save = async (tk) => {
    await save(tk);
    if (terminal(tk.state)) terms.push(tk);
  };
  const m = new Manager({
    store,
    runner,
    resolve: async () => cands,
    workDir: async () => {
      const d = await mkdtemp(join(tmpdir(), 'E8-ws-'));
      ws.push(d);
      return d;
    },
    ...extra,
  });
  // Close first: the interrupted runs write their terminal records, then the directories go.
  t.after(async () => {
    await m.close();
    for (const d of [data, ...ws]) await rm(d, { recursive: true, force: true });
  });
  return { m, terms, ws };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitState(m: Manager, id: string, want: State): Promise<Task> {
  const deadline = Date.now() + 10_000;
  let last: Task | null = null;
  while (Date.now() < deadline) {
    try {
      last = await m.show(id);
      if (last.state === want) return last;
    } catch {
      // not yet visible
    }
    await sleep(5);
  }
  assert.fail(`task ${id} state = ${last?.state}, want ${want}`);
}

export async function eventually(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(5);
  }
  assert.fail(what);
}

/** Hand-written, never taken from the implementation. */
export function scratchSection(taskDir: string, rawDir: string): string {
  return '\n# Scratch\n\n' +
    "This task's disposable output goes into its own scratch directories, both already created:\n\n" +
    '- other output: ' + taskDir + ' (the environment variable PF_SCRATCH_DIR carries it);\n' +
    '- raw data — batch JSON, logs, downloaded archives, history exports: ' + rawDir + ' (PF_SCRATCH_RAW_DIR).\n\n' +
    'Write nothing else into the workspace.\n';
}
