import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { LaneHeader, LanePin } from '@polyforge/contract';
import { createBus } from '@polyforge/events';
import { Guard, recordOwnerAnswer, runTools, Slots, ticketButler, type ButlerTurn, type ToolInputs, type ToolOptions, type ToolPrincipal } from '@polyforge/execution';
import { errorText, PfError } from '@polyforge/kernel';
import { conciseRule } from '@polyforge/session/host';
import { contentHash, formatLane, workflow } from '@polyforge/workflow/host';

export type Row = [channel: Channel, name: string, value: unknown];
export type Channel = 'state' | 'events' | 'reports' | 'locks' | 'sessions' | 'letters' | 'forge' | 'butler';
type Reply = { status: string; key?: string; token?: string };

const wi = 'W1', hub = 'test', project = 'p';
const owner: ToolPrincipal = { kind: 'user' };
const header: LaneHeader = {
  format: 1, lane: 'parity', summary: 'Parity', max_rework: 1, branch: 'task-{seq}',
  done: [{ handoff: 'verdict' }, { evidence: 'unit' }],
  steps: [
    { id: 'build', run: 'session', brief: 'build.md', budget: '30m' },
    { id: 'review', run: 'session', brief: 'review.md', metric: 'review', access: { files: 'read-only' }, owes: [{ handoff: 'verdict' }] },
    { id: 'sync', run: 'tool:sync', brief: 'sync.md' },
    { id: 'verify', run: 'session', brief: 'verify.md', owes: [{ evidence: 'unit' }] },
    { id: 'publish', run: 'tool:publish' },
    { id: 'merge', run: 'tool:merge' },
  ],
};

const execFileAsync = promisify(execFile);
export async function git(cwd: string, ...args: string[]) {
  const argv = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args];
  return (await execFileAsync('git', argv, { cwd, encoding: 'utf8' })).stdout.trim();
}
function save(root: string, path: string, content: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
async function commit(dir: string, path: string, content: string) {
  save(dir, path, content);
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-qm', path);
  return git(dir, 'rev-parse', 'HEAD');
}
async function until(ready: () => boolean, what: string) {
  for (const end = Date.now() + 40_000; !ready();) {
    if (Date.now() > end) throw new Error(`play: waited too long for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

export async function stage(root: string, kept?: { harness: [string, 'pi' | 'claude'][]; attrs: Record<string, unknown>; forge: { published: string; merged: string } }) {
  const rows: Row[] = [];
  const note = (channel: Channel, name: string, value?: unknown) => {
    rows.push([channel, name, value === undefined ? null : JSON.parse(JSON.stringify(value))]);
  };
  const remote = join(root, 'remote'), capsules = join(root, 'hub'), capsuleRemote = join(capsules, `${wi}.git`);
  if (!kept) {
    mkdirSync(remote);
    mkdirSync(capsuleRemote, { recursive: true });
    await git(remote, 'init', '-q', '-b', 'main');
    await commit(remote, 'one', 'first\n');
    await git(capsuleRemote, 'init', '-q', '--bare', '-b', 'main');
    await git(capsuleRemote, 'config', 'receive.shallowUpdate', 'true');
  }
  save(root, 'workspace/AGENTS.md', 'Workspace rule.\n');
  const files: Record<string, string> = { 'LANE.md': formatLane(header, 'How this workflow runs.') };
  for (const { id, brief } of header.steps) if (brief) files[brief] = `# ${id}: the ${id} duty\n\nDo ${id}.\n`;
  for (const [path, body] of Object.entries(files)) save(root, `custom-workflows/parity/${path}`, body);
  const pin: LanePin = { source: 'workspace', name: 'parity', version: 0, hash: contentHash(files) };
  const { lanes } = workflow({ factory: join(root, 'factory'), custom: join(root, 'custom-workflows') });

  const attrs = kept?.attrs ?? {}, forge = kept?.forge ?? { published: '', merged: '' };
  const leases: (Reply | Promise<Reply> | Error)[] = [];
  const renewals: Error[] = [];
  const harness = new Map(kept?.harness);
  const unavailable = new Set<string>();
  let last = harness.size;
  return { root, rows, note, remote, capsules, pin, lanes, attrs, forge, leases, renewals, harness, unavailable,
    opens(kind: 'pi' | 'claude') { const id = `s${++last}`; harness.set(id, kind); return id; } };
}
type Stage = Awaited<ReturnType<typeof stage>>;

export async function host(on: Stage) {
  let dead = false;
  const note = (channel: Channel, name: string, value?: unknown) => { if (!dead) on.note(channel, name, value); };
  const quiet = <T>(value: T): T | Promise<never> => dead ? new Promise<never>(() => {}) : value;
  const root = join(on.root, 'runs');
  const bus = createBus();
  const slots = new Slots({ job: 2, task: 1, heavy: 1 }, bus);
  let pushed = 0;
  const seen = { ...bus, publish(topic: string, kind: string, data: unknown) {
    const { seq } = (data ?? {}) as { seq?: number };
    // The capsule pushes again every few seconds on its own.
    if (!(kind === 'published' && seq === pushed)) note('events', kind, data);
    if (kind === 'published') pushed = seq!;
    return bus.publish(topic, kind, data);
  } };
  const lease = async (reply: Stage['leases'][number] | undefined, repo: string) => {
    const answer = await quiet(reply ?? { status: 'granted' });
    if (answer instanceof Error) throw answer;
    return { key: `key-${repo}`, token: `token-${repo}`, ...answer };
  };
  const guard: Guard = new Guard({ root, hub, slots, bus: seen, stepTimeoutMs: 3_600_000,
    stop: (_, id, cause) => tools.close(id, cause),
    pendingwrites: { async enqueue(comment) { note('reports', 'comment', comment); } },
    sessionMessages: id => on.harness.has(id) ? [id] : [],
    capsule: { remoteBase: on.capsules, sessionID: () => dead ? undefined : 'secret', history: () => [], log() {} },
    landing: { branch: () => 'main', renewMs: 3_600_000, pollMs: 1, client: {
      async acquireLease(_: string, input: { repo: string }) { note('locks', 'acquire', input); return lease(on.leases.shift(), input.repo); },
      async renewLease(_: string, input: unknown) {
        note('locks', 'renew', input);
        const refused = on.renewals.shift();
        if (refused) throw refused;
      },
      async releaseLease(_: string, input: unknown) { note('locks', 'release', input); },
      async lookupLease(id: string) { note('locks', 'lookup', id); return { key: 'key-looked-up' }; },
    } as never },
  });
  let dispatchSeq = 0;
  const dispatches = new Map<string, { round: number }>();
  const stampDispatch = (env: Readonly<Record<string, string>>) => {
    const state = dispatches.get(env.PF_STEP_TOKEN);
    if (!state) throw new Error(`missing dispatch token: ${env.PF_STEP_TOKEN}`);
    const round = Number(env.PF_ROUND);
    state.round = round;
    dispatches.delete(env.PF_STEP_TOKEN);
    (env as Record<string, string>).PF_STEP_TOKEN = `token-${env.PF_STEP}-${round}`;
  };
  const options: ToolOptions = { root, hub, guard, mergeRules: '.polyforge/integrate.conf', snapshot: on.lanes.snapshot,
    async claim() {
      note('reports', 'claim');
      return { project, lane: 'parity', seq: 7, goal: 'Do the thing\nand more', content: 'What to do.',
        settings: { models: ['pi:vendor/base'], step: { review: { models: ['claude:reviewer:high'], params: { depth: 'full' } } } },
        repos: [{ name: 'r', source: on.remote, target: 'main', branch: 'task' }] };
    },
    async pin(_, pin) { note('reports', 'pin', pin); },
    sessions: {
      async start(_, input) {
        stampDispatch(input.profile.env);
        const id = on.opens(input.harness as 'pi' | 'claude');
        note('sessions', 'start', { id, ...input });
        return { id };
      },
      async resume(_, input) {
        stampDispatch(input.profile.env);
        note('sessions', 'resume', input);
        return { id: input.id };
      },
      async deliver(_, input) { note('sessions', 'deliver', input); return { accepted: true }; },
      stop(_, input) { note('sessions', 'stop', input); },
      promote(id) { note('sessions', 'promote', id); },
    },
    sessionHarness: id => on.harness.get(id),
    candidate(name, _, step) {
      if (on.unavailable.has(step)) throw new Error(`No model available for ${step}`);
      const [harness, model] = (name ?? 'pi:vendor/none').split(':') as ['pi' | 'claude', string];
      return { harness, requested: { model: { id: model } } };
    },
    mailbox: {
      async hold(id) { note('letters', 'hold', id); },
      async resume(id, kind, onBoundary) {
        note('letters', 'resume', { id, kind });
        if (kind === 'formal') onBoundary?.();
        if (kind !== undefined) return;
        const { step, round } = guard.get(wi), brief = tools.takeBrief(id, `${hub}/${wi}/${step}/${round}/${id}`);
        if (brief) note('letters', 'brief', brief);
      },
      async expireDispatch(id, reason, _, opts) { note('letters', 'expire', { id, reason, ...opts }); },
      for: principal => ({ async send(from: string, to: string, content: unknown) {
        note('letters', 'send', { principal, from, to, content });
        return { id: 'q1', to };
      } }) as never,
      async ownerMessage(_, id) { note('letters', 'read', id); return id === 'reply-1' ? { workItem: wi } as never : undefined; },
    },
    dispatch(_, step) {
      const placeholder = `pending-${++dispatchSeq}`;
      const state = { round: 0 };
      dispatches.set(placeholder, state);
      return {
        language: 'zh',
        env: { PF_STEP_TOKEN: placeholder },
        bind(id: string) { note('sessions', 'bind', { step, round: state.round, id }); },
        revoke() { note('sessions', 'revoke', { step, round: state.round }); },
      };
    },
    memberFailed(failure) { seen.publish(`run/${hub}/${wi}`, 'member.failed', failure); },
    workspaceOf: () => join(on.root, 'workspace'),
    async inject(_, step) { return `Where the ${step} step writes.`; },
    stepServices: { async prepare(_, branch) { return { slug: 'demo-7', memory: `What is remembered (${branch}).` }; },
      async flush(run) { note('reports', 'flush', { step: run.step, round: run.round }); } },
    async cancel(id) { note('reports', 'cancel', id); },
    progress(run, draft) { note('reports', 'progress', { status: run.status, step: run.step, round: run.round, awaiting: run.awaiting, draft }); },
    async attrs(_, patch) { note('reports', 'attrs', patch); Object.assign(on.attrs, patch); },
    async workItem() { note('reports', 'workItem'); return { attrs: on.attrs }; },
    async questions() { return [{ id: 'q1', text: 'which one' }]; },
    forge: {
      async inspect() { return { ...on.forge, head: on.forge.published || undefined }; },
      async publish({ head, base, title }) { note('forge', 'publish', { head, base, title }); on.forge.published = head; return 'pr-1'; },
      async merge({ repo, head }) {
        note('forge', 'merge', head);
        await git(repo.dir, 'push', '-q', 'origin', `${head}:refs/heads/landed`);
        await git(on.remote, 'merge', '-q', '--ff-only', 'landed');
        on.forge.merged = head;
        return { commit: head };
      },
      async record(_, at) { note('forge', 'record', at); },
      async clean({ head }) { note('forge', 'clean', head); },
    },
  };
  const tools = runTools(options);

  const turns: { input: ButlerTurn; done(): void }[] = [];
  const butler = ticketButler({ hub, project, wi, root, bus, guard,
    async park(run, why, question) {
      note('butler', 'park', { why, question });
      return tools.call(owner, '/run/decide', { wi, action: 'park', why, question, expect: run });
    },
    async turn(input) {
      if (dead) return;
      await new Promise<void>(done => turns.push({ input, done }));
    },
    onError(error) { note('butler', 'error', errorText(error)); } });

  function look() {
    const { lane: _lane, ...run } = guard.get(wi);
    note('state', 'run', run);
    note('state', 'members', guard.members(wi));
  }
  const attempt = async (name: string, call: () => Promise<unknown>) => {
    try {
      const result = await call();
      note('state', name, result);
      return result;
    } catch (error) {
      note('state', `${name} refused`, errorText(error));
    } finally { if (!dead) look(); }
  };
  const run = (path: keyof ToolInputs, input: object = {}) => attempt(path, async () => {
    const { step, round } = guard.get(wi);
    const result = await tools.call(owner, path as never, { wi, ...(path === '/run/decide' && { expect: { step, round } }), ...input } as never);
    return path === '/run/decide' ? undefined : result;
  });
  const session = (step: string) => {
    const now = guard.get(wi);
    return now.session && now.step === step ? now.session : guard.members(wi).woken[step]?.session;
  };
  const as = (step: string): ToolPrincipal => ({ kind: 'step', wi, session: session(step) });
  return {
    guard, tools, butler, bus, look, run, attempt,
    repo: join(root, wi, 'repos', 'r'),
    decide: (action: string, why: string, more: object = {}) => run('/run/decide', { action, why, ...more }),
    step: (step: string, more: object = {}) => run('/agent/start', { role: 'step', step, ...more }),
    handoff(step: string, status: 'done' | 'ask' | 'fail', body: string) {
      return attempt(`${step} hands off`, () => tools.call(as(step), '/step/handoff', { status, body }));
    },
    async check(step: string, exit: number) {
      const p = as(step);
      await attempt('check runs', async () => {
        const begun = await tools.call(p, '/step/run', { phase: 'begin', argv: ['npm', 'test'], label: 'unit', repo: 'r', heavy: true }) as { id: string; path: string };
        writeFileSync(begun.path, 'ran\n');
        return tools.call(p, '/step/run', { phase: 'end', id: begun.id, exit });
      });
    },
    letter: (from: string, step: string) => attempt(`${from} writes to ${step}`, () => tools.wake({ wi, step, from })),
    leaves: (step: string, cause: string) => attempt(`${step} leaves`, () => tools.ended(session(step)!, cause)),
    async turn(kind: string, act: () => Promise<unknown> = async () => {}) {
      await until(() => turns.length > 0, `the butler to hear ${kind}`);
      const { input, done } = turns.shift()!;
      if (!input.events.some(event => event.kind === kind)) throw new Error(`play: the butler heard ${JSON.stringify(input.events)}, not ${kind}`);
      // Written here, not when it arrives: that is a timer, and may come while the play still does the last thing.
      note('butler', 'turn', input);
      await act();
      done();
      await until(() => !butler.busy || turns.length > 0, 'the turn to end');
    },
    async begin() { await butler.start(); await new Promise(resolve => setTimeout(resolve, 20)); },
    async recover() { await attempt('recovers', () => guard.recover()); },
    kill() { dead = true; butler.stop(); for (const { done } of turns) done(); },
  };
}
type Host = Awaited<ReturnType<typeof host>>;

export const verdict = (word: string) => `---\nverdict: ${word}\n---\nReviewed.`;
export async function open(on: Stage) {
  const h = await host(on);
  await h.tools.call(owner, '/run/start', { wi });
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid']]) await git(h.repo, 'config', key, value);
  h.look();
  await h.begin();
  return h;
}
export const builds = async (h: Host, content = 'work\n') => {
  await commit(h.repo, 'two', content);
  await h.handoff('build', 'done', 'Built it.');
};

export const plays: Record<string, { filled: Channel[]; play(on: Stage): Promise<Host> }> = {
  smooth: { filled: ['state', 'events', 'reports', 'locks', 'sessions', 'letters', 'forge', 'butler'], async play(on) {
    const h = await open(on);
    await h.turn('run.opened', () => h.step('build', { context: 'Start with the parser.' }));
    await builds(h);
    await h.turn('step.handed_off', async () => {
      await h.decide('next', 'built', { target: 'review' });
      await h.step('review');
    });
    await h.handoff('review', 'done', verdict('merge'));
    await h.turn('step.handed_off', async () => {
      await h.run('/run/sync');
      await h.step('verify');
    });
    await h.check('verify', 0);
    await h.run('/run/check', { step: 'verify' });
    await h.run('/run/evidence', { label: 'unit' });
    await h.handoff('verify', 'done', 'Checked.');
    await h.turn('step.handed_off', async () => {
      await h.run('/run/publish');
      await h.run('/run/merge');
      await h.decide('done', 'too early');
      await h.run('/run/wrap');
      await h.run('/run/show');
      await h.decide('done', 'all of it is in');
    });
    return h;
  } },
  rework: { filled: ['state', 'events', 'reports', 'sessions', 'letters', 'butler'], async play(on) {
    const h = await open(on);
    await h.turn('run.opened', () => h.step('build'));
    await builds(h);
    await h.turn('step.handed_off', () => h.step('review'));
    await h.handoff('review', 'done', verdict('redo'));
    await h.turn('step.handed_off', async () => {
      await h.decide('rework', 'the reviewer wants it again', { target: 'build' });
      await h.step('build', { resume: true, context: 'Fix the second case.' });
    });
    await builds(h, 'better\n');
    await h.turn('step.handed_off', () => h.step('review', { resume: true }));
    await h.handoff('review', 'done', verdict('redo'));
    await h.turn('step.handed_off', () => h.decide('rework', 'again', { target: 'build' }));
    await h.attempt('the owner lets it go on', () => h.tools.resume(wi));
    await h.turn('run.resumed', async () => {
      await h.decide('rework', 'the owner allows one more', { target: 'build', perOwner: 'reply-1' });
      await h.step('build', { harness: 'claude', model: 'stronger' });
    });
    await builds(h, 'best\n');
    await h.turn('step.handed_off', () => h.step('review'));
    await h.handoff('review', 'done', 'Fine, no verdict written.');
    await h.turn('step.handed_off', async () => {
      await h.run('/run/wrap');
      await h.decide('done', 'nothing owed?');
      await h.decide('done', 'let it through', { perOwner: 'reply-9' });
      await h.decide('fail', 'the reviewer never said yes');
    });
    return h;
  } },
  'side-by-side': { filled: ['state', 'events', 'sessions', 'letters', 'butler'], async play(on) {
    const h = await open(on);
    await h.turn('run.opened', () => h.step('build'));
    await h.letter('build', 'review');
    await h.letter('build', 'review');
    await h.handoff('review', 'done', verdict('merge'));
    await h.leaves('review', 'ended_without_result');
    await h.letter('build', 'review');
    await builds(h);
    await h.turn('step.handed_off', async () => {
      await h.step('build', { resume: true, context: 'One more thing.' });
      await h.step('build', { context: 'And this.' });
    });
    await h.handoff('build', 'done', 'Really done.');
    await h.turn('step.handed_off', () => h.step('review', { context: 'It is your turn.' }));
    await h.letter('review', 'build');
    await h.handoff('review', 'done', verdict('merge'));
    on.unavailable.add('verify');
    await h.turn('step.handed_off', async () => { await h.letter('review', 'verify'); });
    await h.turn('member.failed', async () => { await h.run('/run/sync'); });
    await h.leaves('build', 'gone');
    await h.run('/run/stop');
    return h;
  } },
  ask: { filled: ['state', 'events', 'reports', 'sessions', 'letters', 'butler'], async play(on) {
    const h = await open(on);
    await h.turn('run.opened', () => h.step('build'));
    await h.handoff('build', 'ask', 'Left or right?');
    await h.turn('step.handed_off', async () => {
      await h.decide('park', 'only the owner knows');
      await h.decide('park', 'only the owner knows', { question: 'Left or right?', options: [{ id: 'l', label: 'Left' }, { id: 'r', label: 'Right' }] });
    });
    recordOwnerAnswer(join(on.root, 'runs'), wi, { id: 'reply-1', wi, project, text: 'Left.', at: 'then', frozenLane: { note: 'as it was' } });
    await h.attempt('the owner answers', () => h.tools.resume(wi));
    await h.turn('run.resumed', () => h.step('build', { resume: true, context: 'The owner says: Left.' }));
    await h.handoff('build', 'ask', 'And how far?');
    await h.turn('step.handed_off', () => h.decide('park', 'asks again', { question: 'How far?' }));
    await h.letter('review', 'build');
    await h.attempt('the owner answers', () => h.tools.resume(wi));
    await h.turn('run.resumed', () => h.step('build', { resume: true }));
    await h.attempt('the owner pauses', () => h.tools.pause(wi));
    await new Promise(resolve => setTimeout(resolve, 1_100));
    await h.attempt('the owner continues', () => h.tools.resume(wi));
    await h.turn('run.resumed', () => h.step('build', { resume: true }));
    await h.leaves('build', 'quota');
    await h.turn('step.ended');
    await h.attempt('checks for stuck', () => h.butler.checkStuck());
    await h.turn('run.stuck');
    await h.attempt('checks for stuck', () => h.butler.checkStuck());
    await h.attempt('the owner cancels', () => h.tools.cancel(wi));
    return h;
  } },
  queue: { filled: ['state', 'events', 'locks', 'forge', 'reports', 'butler'], async play(on) {
    const h = await open(on);
    await h.turn('run.opened', () => h.step('build'));
    await builds(h);
    await h.turn('step.handed_off', () => h.step('review'));
    await h.handoff('review', 'done', verdict('merge'));
    const free = Promise.withResolvers<Reply>();
    on.leases.push({ status: 'queued' }, free.promise);
    await h.turn('step.handed_off', () => h.run('/run/sync'));
    await h.attempt('checks for stuck', () => h.butler.checkStuck());
    free.resolve({ status: 'granted' });
    await h.turn('landing.granted', async () => {
      await h.run('/run/sync');
      await h.step('verify');
    });
    await h.check('verify', 1);
    await h.check('verify', 0);
    await h.handoff('verify', 'done', 'Checked.');
    on.renewals.push(new PfError('CORE-409', 'someone else has it'));
    await h.turn('step.handed_off', async () => {
      await h.run('/run/publish');
      await h.run('/run/merge');
    });
    await h.turn('landing.lost', async () => {
      await h.run('/run/sync');
      await commit(on.remote, 'elsewhere', 'moved\n');
      await h.run('/run/merge');
      await h.run('/run/sync');
      await h.step('verify', { resume: true });
    });
    await h.check('verify', 0);
    await h.handoff('verify', 'done', 'Checked again.');
    await h.turn('step.handed_off', async () => {
      await h.run('/run/publish');
      await h.run('/run/merge');
      await h.run('/run/wrap');
      await h.decide('done', 'landed');
    });
    return h;
  } },
  restart: { filled: ['state', 'events', 'locks', 'sessions', 'letters', 'butler'], async play(on) {
    let h = await open(on);
    const again = async () => {
      h.kill();
      h = await host(on);
      on.note('state', 'the host starts again');
      await h.recover();
      await h.begin();
    };
    await h.turn('run.opened', () => h.step('build'));
    await again();
    await h.turn('run.recovered', () => h.step('build', { resume: true }));
    await h.letter('build', 'review');
    await again();
    await h.turn('run.recovered');
    await h.step('build', { resume: true });
    await builds(h);
    await h.turn('step.handed_off', () => h.step('review', { resume: true }));
    await h.handoff('review', 'done', verdict('merge'));
    await h.turn('step.handed_off', () => h.run('/run/sync'));
    await again();
    await h.turn('run.recovered', () => h.decide('park', 'stop here', { question: 'Go on?' }));
    await again();
    await h.attempt('the owner answers', () => h.tools.resume(wi));
    await h.turn('run.resumed', () => h.run('/run/sync'));
    return h;
  } },
};

function settle(rows: Row[], root: string): Row[] {
  const names = new Map<string, string>();
  const named = (kind: string) => (found: string) => {
    if (!names.has(found)) names.set(found, `<${kind}${[...names.values()].filter(name => name.startsWith(`<${kind}`)).length + 1}>`);
    return names.get(found)!;
  };
  let text = JSON.stringify(rows).replaceAll(root, '<root>').replaceAll(JSON.stringify(conciseRule()).slice(1, -1), '<concise>')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<time>')
    .replace(/\b[0-9a-f]{64}\b/g, '<hash>')
    .replace(/\bl[rc]_[0-9a-f]{32}\b/g, named('request'))
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, named('member'))
    .replace(/\b[0-9a-f]{40}\b/g, named('commit'));
  for (const [found, name] of names) if (name.startsWith('<commit')) text = text.replaceAll(new RegExp(`\\b${found.slice(0, 7)}\\b`, 'g'), name);
  return JSON.parse(text);
}

export async function perform(name: string): Promise<Row[]> {
  const root = mkdtempSync(join(tmpdir(), 'parity-'));
  const on = await stage(root);
  let h: Host | undefined;
  try {
    h = await plays[name]!.play(on);
    on.note('state', 'ledger', h.guard.ledger(wi));
    return settle(on.rows, root);
  } catch (error) {
    throw new Error(`${name} stopped after ${JSON.stringify(on.rows.filter(([, name]) => !['run', 'members'].includes(name)).slice(-6))}`, { cause: error });
  } finally {
    h?.kill();
    await h?.guard.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
