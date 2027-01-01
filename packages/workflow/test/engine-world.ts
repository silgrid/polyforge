import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { butlerSession, Guard, runs, runWords, serve, Slots, type Crashpoint, type CrashpointKind, type GuardFollow, type RunOptions, type RunParts, type SessionParts } from '@polyforge/workflow/host';
import { fakeHost, kept, until } from './stand-ins.ts';

export const id = 'run_3', project = 'notes';
const hub = 'here';
export const owner = { kind: 'user' } as const;
export function stage(t: TestContext, home = 'runs') {
  const root = mkdtempSync(join(tmpdir(), 'engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const place = (run: string) => join(root, home, run), dir = place(id);
  mkdirSync(join(dir, 'lane'), { recursive: true });
  mkdirSync(join(dir, 'artifacts'));
  for (const name of ['LANE', 'write', 'check']) writeFileSync(join(dir, 'lane', `${name}.md`), `${name === 'LANE' ? '---\nlane: note\n---\n' : ''}The ${name} text.\n`);
  mkdirSync(join(root, 'runs', id), { recursive: true });
  return { root: join(root, 'runs'), place, dir, ...kept() };
}

export type World = ReturnType<typeof stage>;
export function engine(on: World, more: Partial<Pick<RunParts, 'stamp' | 'prepare' | 'program' | 'place' | 'label' | 'checkFields' | 'checkOwe' | 'show' | 'background' | 'actions'>> & Pick<RunOptions, 'memberFailed'> & { jobs?: Slots; follow?: GuardFollow; expire?(): Promise<void>; crashpoint?(point: Crashpoint, runId: string, kind: CrashpointKind): void } = {}) {
  const { jobs = new Slots({ job: 1, task: 1, heavy: 1 }), memberFailed, follow, expire, crashpoint, ...given } = more;
  const host = fakeHost(on), { bus, turns, note } = host;
  const guard: Guard = new Guard({ root: on.root, hub, bus, slots: jobs, stepTimeoutMs: 3_600_000,
    stop: (_, session, cause) => life.close(session, cause), sessionMessages: session => [session], ...(crashpoint && { crashpoint }),
  }, { dir: on.place, apart: () => undefined, ...(follow && { follow: () => follow }) });
  const options: RunOptions = { hub, guard, memberFailed, log: note,
    sessions: host.steps,
    dispatch: () => ({ env: {}, revoke() {} }), mailbox: { async resume(session) { note(`letters ${session}`); }, async expireDispatch() { await expire?.(); } },
  };
  const parts: RunParts = { dir: on.place, words: runWords,
    place: (_run, { repo }) => {
      if (repo) throw new Error(`Unknown repository: ${repo}`);
      return undefined;
    },
    ask: async (_, question) => { note(`ask ${question}`); }, candidate: () => ({ harness: 'pi' }), prepare: () => ({}),
    opening: () => 'Be brief.', background: async (_, step) => [`Known to ${step}.`], cleanup() {},
    program: async () => ({ workspace: on.root, env: {} }), ...given };
  const { handlers, life, pause, resume } = runs(options, parts);
  const call = serve(options, handlers);

  const ending = new Set<Promise<unknown>>();
  const butlerParts: SessionParts = { dir: parts.dir, words: runWords, answers: { pending: () => [], consume() {} }, select: async () => ({ harness: 'pi', requested: undefined }),
    agent: async () => undefined, books: async () => ({ handbooks: 'How to run it.' }), addressBook: () => '',
    pass: generation => ({ env: { GENERATION: String(generation) }, bind() {}, revoke() {} }), threshold: () => Infinity };
  const butler = butlerSession({ hub, project, wi: id, cwd: on.root, bus, guard, sessions: host.butlers, ending, async park() {},
    mailbox: { async resume() {}, async migrate() {}, async migrateSession(_, from) { note(`letters move from ${from}`); } },
    onError(error) { if (!host.dead) throw error; } }, butlerParts, () => { note('butler gone'); });
  const worker = (step: string) => {
    const now = guard.get(id);
    return { kind: 'step', wi: id, session: now.step === step && now.session ? now.session : guard.members(id).woken[step]?.session } as const;
  };
  return { guard, butler, pause, resume, life, call,
    async turn(kind: string, act: () => Promise<unknown>) {
      const turn = await until(() => turns.shift());
      assert.match(turn.text, new RegExp(`"kind":"${kind}"`));
      await act();
      turn.end();
      return turn;
    },
    dispatch: (step: string, more: object = {}) => call({ kind: 'butler' }, '/agent/start', { wi: id, role: 'step', step, ...more }),
    decide: (action: 'rework' | 'done' | 'park', why: string, more: object = {}) =>
      call({ kind: 'butler' }, '/run/decide', { wi: id, action, why, expect: guard.get(id), ...more }),
    handoff: (step: string, status: 'done' | 'ask', body: string) => call(worker(step), '/step/handoff', { status, body }),
    async counts(exit: number) {
      const begun = await call(worker('write'), '/step/run', { phase: 'begin', argv: ['wc'], label: 'words' }) as { id: string };
      await call(worker('write'), '/step/run', { phase: 'end', id: begun.id, exit });
    },
    async die() { host.die(); await butler.stop(); } };
}
