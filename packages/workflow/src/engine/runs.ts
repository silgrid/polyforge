import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  actionOf, isRunID, RunsScope,
  type AgentSettings, type LaneActionMeta, type LaneHeader, type LanePin, type LaneRead, type QuotaWait, type WorkflowRun, type WorkflowRunState,
} from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import type { Bus } from '@polyforge/events';
import { errorText, PfError } from '@polyforge/kernel';
import { oweKey, splitLane } from '../model/header.ts';
import { frozenWorkflowFacts, movesRun, pinVersion, project as replay, runOpen, startsStep, stoodAt, type Choice, type Decision, type LaneSnapshot, type LedgerEntry, type Run } from '../model/run.ts';
import type { ActionMap } from './actions.ts';
import { butlerSession, type SessionOptions, type SessionParts } from './butler-session.ts';
import type { ButlerParts } from './butler.ts';
import { owesOf } from './check.ts';
import { Guard, type GuardOptions } from './guard.ts';
import { handoffs } from './records.ts';
import { runs, serve } from './run.ts';
import { checkStepActions } from './script.ts';
import { freezeHeader } from './snapshot.ts';
import { speaking } from './speak.ts';
import { runDir, Store } from './store.ts';
import type { RunOptions, RunParts, StepSettings } from './step.ts';
import { runWords as words } from './words.ts';

export type RunInput = { name: string; workspace: string; text?: string; params?: Record<string, string>; opener?: string; boundTo?: string };
export type Unmet = { tools: string[]; branch?: string; verbs: { step: string; names: string[] }[]; evidence: { step?: string; names: string[] }[] };
export type RunLetter = { id: string; from: string; to: string; wi: string; text: string };

type Lane = LaneSnapshot & Omit<RunInput, 'name' | 'params'> & { header: LaneHeader };
type Row = ReturnType<typeof butlerSession>;
const { hub, project } = RunsScope;
const laneOf = (run: Run) => run.lane as Lane;
const askedText = (run: Run) => laneOf(run).text && `开它的人交代：\n${laneOf(run).text}`;
export const openerOf = (run: Run) => run.opener ?? laneOf(run).opener;
const refused = (text: string) => new PfError(ERROR_CODES.ErrDaemonConflict, text);

export type WorkflowRunsOptions = Pick<GuardOptions, 'root' | 'slots' | 'deadlineCause' | 'heldMs' | 'sessionMessages' | 'crashpoint'>
  & Pick<RunOptions, 'sessionHarness' | 'dispatch' | 'memberFailed' | 'waitsFor' | 'stopStarted' | 'onStepCommand'> & {
  bus: Bus;
  sessions: NonNullable<RunOptions['sessions']> & SessionOptions['sessions'];
  mailbox: NonNullable<RunOptions['mailbox']> & SessionOptions['mailbox'];
  tell(letter: RunLetter): void;
  lanes: { read(name: string): Promise<LaneRead>; snapshot(name: string, dir: string, pin: LanePin): Promise<unknown> };
  actions?: ActionMap;
  steps: Pick<RunParts, 'candidate' | 'program' | 'prepare' | 'opening' | 'background' | 'cleanup' | 'place'>;
  executor: Pick<SessionParts, 'pass' | 'threshold'> & {
    select(workspace: string, models: string[] | undefined): ReturnType<SessionParts['select']>; handbook(): Promise<string>; addressBook(runId: string): string;
  };
  projects: { freeze(name: string, project?: string): StepSettings; agent(name: string, project?: string): AgentSettings | undefined };
  elsewhere: { evidence: readonly string[]; refusal(name: string, unmet: Unmet): string };
  home(workspace: string): string;
  stepTimeoutMs(): number;
  reap(runId: string): Promise<void>;
  admission(workspace?: string): void;
  quota?(run: Run): QuotaWait | undefined;
  openerName?(opener: string): string | undefined;
  changed?(run: Run): void;
  log(line: string): void;
};

export function unmet(
  { steps, done = [], branch }: LaneHeader,
  elsewhere: readonly string[],
  knownActions?: ReadonlySet<string> | Readonly<Record<string, unknown>>,
): Unmet | undefined {
  const known = knownActions instanceof Set ? knownActions : new Set(Object.keys(knownActions ?? {}));
  const evidence = (keys: string[]) => keys.filter(key => elsewhere.some(name => key === `evidence:${name}`)).map(key => key.slice('evidence:'.length));
  const owed = steps.map(step => ({ step: step.id, names: evidence(owesOf(step)) })), all = new Set(owed.flatMap(({ names }) => names));
  const found: Unmet = {
    tools: steps.flatMap(step => {
      const name = actionOf(step);
      return !name || name === 'script' || known.has(name) ? [] : [name];
    }),
    ...(branch && { branch }),
    verbs: steps.flatMap(({ id, hub: asked }) => asked?.verbs.length ? [{ step: id, names: asked.verbs }] : []),
    evidence: [...owed, { names: evidence(done.map(oweKey)).filter(name => !all.has(name)) }].filter(({ names }) => names.length),
  };
  return found.tools.length || found.branch || found.verbs.length || found.evidence.length ? found : undefined;
}

export function pendingAsk(
  runId: string,
  ledger: readonly LedgerEntry[],
  actions?: Readonly<Record<string, LaneActionMeta>>,
): { run: Run; entry: LedgerEntry; decision: Decision } | undefined {
  let run: Run | undefined;
  let asked: { entry: LedgerEntry; decision: Decision } | undefined;
  for (const entry of ledger) {
    run = replay(runId, run, entry, actions);
    if (run.status !== 'needs_owner') asked = undefined;
    else if (entry.change.kind === 'decision' && !entry.change.held) asked = { entry, decision: entry.change };
  }
  return run && asked ? { run, ...asked } : undefined;
}

export function workflowRunState({ status, held }: Pick<Run, 'status' | 'held'>, hasQuestion: boolean): WorkflowRunState {
  if (hasQuestion) return 'waiting';
  if (held) return 'stopped';
  if (status === 'needs_owner') return 'waiting';
  if (status === 'fail') return 'failed';
  if (status === 'done') return 'done';
  return 'running';
}

export function runResult({ wi: runId, status, held }: Run, name: string, last: LedgerEntry['change'], dir: string) {
  const all = handoffs(dir), said = status === 'fail' ? all.at(-1) : all.findLast(row => row.status === 'done');
  return [`${name}（${runId}）${held ? '已暂停' : status === 'done' ? '做完了' : '没做成'}：${last.kind === 'decision' ? last.why : ''}`, `目录：${dir}`,
    said && `最后一次交接（${said.step}）：\n${said.body}`].filter(Boolean).join('\n\n');
}

export function workflowRuns(options: WorkflowRunsOptions) {
  const { root, bus, sessions, mailbox, lanes, executor, elsewhere, log } = options;
  const dir = (runId: string) => runDir(root, runId);
  const rows = new Map<string, Row>(), ending = new Set<Promise<unknown>>();
  let started = false, stuck: NodeJS.Timeout | undefined;
  const onError = (error: unknown) => log(`workflow: ${errorText(error)}`);

  const guard: Guard = new Guard({ ...options, hub, get stepTimeoutMs() { return options.stepTimeoutMs(); },
    stop: (_, session, cause) => life.close(session, cause),
  }, { dir, actions: options.actions,
    apart(run, other) {
      const { workspace, header } = laneOf(run), its = laneOf(other);
      return header.exclusive && its.workspace === workspace && its.header.lane === header.lane
        ? `${header.lane} 同一工作空间一次只能运行一个，${other.wi} 还在运行` : undefined;
    },
    broken: (runId, error) => log(`workflow ${runId}: ${errorText(error)}`) });
  const store = new Store(root, dir);
  const present = () => guard.list().filter(({ wi: runId }) => existsSync(join(dir(runId), 'ledger.jsonl')));

  function questionFrom(runId: string, ledger: readonly LedgerEntry[]): string | undefined {
    const found = pendingAsk(runId, ledger, guard.actionMeta());
    if (!found) return;
    const { run, decision } = found;
    return decision.question !== undefined
      ? said(run, decision.question, decision.options)
      : `退回已经到上限（${run.rework} 次），还想退回 ${decision.target}：${decision.why}\n再退回一次、换个做法，还是就此结束？`;
  }
  const questionOf = (runId: string) => questionFrom(runId, guard.ledger(runId));
  function said(run: Run, question: string, choices: Choice[] = []) {
    const last = handoffs(dir(run.wi)).at(-1);
    return [question, choices.map(({ id, label }) => `${id}. ${label}`).join('\n'),
      last?.step === run.step && last.status === 'ask' && `步骤 ${last.step} 的原话：\n${last.body}`].filter(Boolean).join('\n\n');
  }
  const runOptions: RunOptions = { ...options, hub, guard, mailbox: { ...mailbox,
    async ownerMessage(_, id) {
      const [, runId, seq] = /^answer:(run_\d+):(\d+)$/.exec(id) ?? [];
      return runId && noteAt(runId, Number(seq)) !== undefined ? { ref: { wi: runId } } : undefined;
    } } };
  const background: RunParts['background'] = async (run, step) => [askedText(run), ...await options.steps.background(run, step)];
  const { handlers, life, decide, decideStopped, runningCommand } = runs(runOptions, {
    ...options.steps, actions: options.actions, background, dir, words, keepsQuestion: true, ask: async () => {},
  });
  const lastMoveOf = (ledger: readonly LedgerEntry[]) => ledger.findLast(({ change }) => movesRun(change))!;
  const lastMove = (runId: string) => lastMoveOf(guard.ledger(runId));
  function noteAt(runId: string, seq: number) {
    const change = guard.list().some(run => run.wi === runId) ? guard.ledger(runId).find(entry => entry.seq === seq)?.change : undefined;
    return change?.kind === 'run.resumed' ? change.note : undefined;
  }
  const heard = new Set<string>();
  const answers: ButlerParts['answers'] = {
    pending(runId) {
      const moves = guard.ledger(runId).filter(({ change }) => movesRun(change));
      const since = moves.findLastIndex(({ change }) => change.kind !== 'run.resumed' && !(change.kind === 'decision' && change.held));
      return moves.slice(since + 1).flatMap(({ seq, change }) => {
        const id = `answer:${runId}:${seq}`;
        return change.kind === 'run.resumed' && change.note !== undefined && !heard.has(id) ? [{ id, wi: runId, text: change.note }] : [];
      });
    },
    consume: (_, id) => { heard.add(id); },
  };

  function tell(run: Run) {
    const { wi: runId } = run, to = openerOf(run);
    if (!to || !run.held && runOpen(run)) return;
    options.tell({ id: run.held ? `stopped:${runId}:${lastMove(runId).seq}` : `result:${runId}`, from: guard.members(runId).butler, to, wi: runId, text: runResult(run, laneOf(run).header.lane, lastMove(runId).change, dir(runId)) });
  }
  function ensure({ wi: runId, lane }: Run) {
    if (rows.has(runId)) return;
    const { workspace, header, boundTo } = lane as Lane;
    const row = butlerSession({ hub, project, wi: runId, cwd: workspace, bus, guard, sessions, mailbox, ending, onError,
      park: (run, why, question) => decide({ wi: runId, action: 'park', why, question, expect: run }) }, {
      dir, words, answers, pass: executor.pass, threshold: executor.threshold, select: models => executor.select(workspace, models),
      agent: async () => options.projects.agent(header.lane, boundTo), books: async () => ({ handbooks: await executor.handbook() }),
      brief: () => brief(runId), addressBook: () => executor.addressBook(runId),
    }, () => { rows.delete(runId); });
    rows.set(runId, row);
    void row.start().catch(onError);
  }
  function brief(runId: string) {
    const run = guard.get(runId), { header } = laneOf(run), params = Object.entries(header.params ?? {});
    const skipped = Object.entries((run.settings as StepSettings).step ?? {}).flatMap(([id, { skip }]) => skip ? [id] : []);
    return [`# 这次运行：${runId}（${header.lane}）`, askedText(run), params.length && `参数：\n${params.map(([key, value]) => `- ${key}：${value}`).join('\n')}`,
      skipped.length && `这个项目跳过的步骤，不派：${skipped.join('、')}`].filter(Boolean).join('\n\n');
  }
  function settle(run: Run) {
    if (runOpen(run)) ensure(run);
    else rows.get(run.wi)?.remove();
    if (!movesRun(guard.ledger(run.wi).at(-1)!.change)) return;
    if (run.status === 'active') return rows.get(run.wi)!.letters();
    try { tell(run); } catch (error) { onError(error); }
  }
  guard.onChange(event => {
    if (!started || 'removed' in event) return;
    settle(event);
    options.changed?.(event);
  });

  function reserve(workspace: string) {
    const home = options.home(workspace);
    mkdirSync(home, { recursive: true });
    for (let n = store.runs().reduce((max, name) => Math.max(max, Number(/^run_(\d+)$/.exec(name)?.[1] ?? 0)), 0) + 1; ; n++) {
      const runId = `run_${n}`;
      try { mkdirSync(join(home, runId)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      symlinkSync(join(home, runId), join(root, runId));
      return runId;
    }
  }
  async function start({ name, params = {}, ...input }: RunInput): Promise<WorkflowRun> {
    const { header, pin, versionLabel } = await lanes.read(name);
    const missing = unmet(header, elsewhere.evidence, guard.actions());
    if (missing) throw refused(elsewhere.refusal(name, missing));
    checkStepActions(header.steps, guard.actions());
    const unknown = Object.keys(params).filter(key => !Object.hasOwn(header.params ?? {}, key));
    if (unknown.length) throw refused(`${name} 没有参数 ${unknown.join('、')}；可用的：${Object.keys(header.params ?? {}).join('、') || '（没有）'}`);
    const settings = options.projects.freeze(name, input.boundTo);
    for (const step of Object.values(settings.step ?? {})) for (const given of Object.keys(params)) delete step.params?.[given];
    const runId = reserve(input.workspace);
    try {
      await lanes.snapshot(name, join(dir(runId), 'lane'), pin);
      const laneVersion = versionLabel && versionLabel !== pinVersion(pin) ? versionLabel : undefined;
      const lane = {
        ...input, project,
        header: freezeHeader({ ...header, params: { ...header.params, ...params } }) as Lane['header'],
        lane_pin: pin,
        ...(laneVersion && { lane_version: laneVersion }),
      };
      await guard.open(runId, lane, settings);
    } catch (error) {
      rmSync(dir(runId), { recursive: true });
      rmSync(join(root, runId));
      throw error;
    }
    return view(guard.get(runId));
  }
  function find(runId: string): Run {
    const run = seek(runId);
    if (!run) throw new PfError(ERROR_CODES.ErrDaemonNotFound, `没有这次运行：${runId}`);
    return run;
  }
  function lastWords({ wi: runId, status }: Run) {
    try { return handoffs(dir(runId)).findLast(row => status === 'fail' || row.status === 'done')?.body; } catch { return undefined; }
  }
  function view(run: Run): WorkflowRun {
    const { wi: runId, step, round } = run;
    const { header, workspace, text, boundTo } = laneOf(run);
    const opener = openerOf(run);
    const openerName = opener ? options.openerName?.(opener) : undefined;
    const ledger = guard.ledger(runId);
    const last = lastMoveOf(ledger).change;
    const question = run.status === 'needs_owner' ? questionFrom(runId, ledger) : undefined;
    const executing = rows.get(runId)?.view();
    const ended = !runOpen(run);
    const result = ended && lastWords(run);
    const quota = run.status === 'active' && !run.held ? options.quota?.(run) : undefined;
    return {
      id: runId, ...frozenWorkflowFacts(run),
      title: text?.trim().split('\n', 1)[0] || header.summary,
      state: workflowRunState(run, question !== undefined),
      ...(step && { step }), round, at: ledger[0]!.at,
      ...(ended && { endedAt: ledger.at(-1)!.at }),
      ...(result && { result }), dir: dir(runId), workspace,
      ...(opener && { opener }), ...(openerName && { openerName }),
      ...(text && { text }), ...(boundTo && { project: boundTo }),
      ...(last.kind === 'decision' && { why: last.why }),
      ...(question && { question }),
      ...(executing?.reason && { trouble: executing.reason }),
      ...(executing?.sessionId && { session: executing.sessionId }),
      ...(quota && { quota }),
    };
  }
  async function stop(runId: string): Promise<WorkflowRun> {
    const run = find(runId);
    if (!runOpen(run)) throw refused(`${runId} 已经结束`);
    if (!run.held) {
      await guard.pause(runId, async () =>
        decideStopped(await life.stop({ wi: runId }), { action: 'park', held: true, why: words.paused }));
    }
    await rows.get(runId)?.rest();
    return view(guard.get(runId));
  }
  async function goOn(runId: string, { note, opener }: { note?: string; opener?: string } = {}): Promise<WorkflowRun> {
    const run = find(runId), question = questionOf(runId);
    if (!runOpen(run)) throw refused(`${runId} 已经结束，不能接着跑；再来就开一次新的`);
    const taken = opener !== undefined && opener !== openerOf(run), waits = question && note === undefined;
    if (run.status === 'active' && (!taken || note !== undefined)) throw refused(`${runId} 没有停着`);
    if (taken) {
      await guard.apply(runId, { kind: 'run.taken', opener }, run);
      if (waits || run.status === 'active') return view(guard.get(runId));
    }
    if (waits) throw refused(`${runId} 在等答复：\n${question}\n带着答复接着跑：pf workflow continue ${runId} --text "…"`);
    await guard.apply(runId, { kind: 'run.resumed', ...(note !== undefined && { note }) }, run);
    return view(guard.get(runId));
  }

  const seek = (runId: string) => present().find(run => run.wi === runId);
  const { inTurn, speak } = speaking({ sessions, find: seek, rowOf: runId => rows.get(runId), stoodAt: runId => stoodAt(seek(runId), guard.ledger(runId)), asks: ({ wi: runId }) => questionOf(runId) !== undefined,
    hear: ({ wi: runId }, note) => resumed(runId, { note }) });
  async function resumed(runId: string, input?: Parameters<typeof goOn>[1]) {
    options.admission(laneOf(find(runId)).workspace);
    return inTurn(runId, () => goOn(runId, input));
  }

  function worked(runId: string) {
    const ledger = guard.ledger(runId), since = ledger.findLastIndex(({ change }) => change.kind === 'run.opened' || change.kind === 'run.resumed');
    return ledger.slice(since).some(({ change }) => startsStep(change, guard.actionMeta()))
      || Object.values(guard.members(runId).woken).some(({ seq }) => seq >= ledger[since]!.seq);
  }
  async function recover() {
    for (const runId of store.runs().filter(isRunID)) await options.reap(runId);
    await guard.recover();
    for (const { wi: runId, status } of guard.list()) if (status === 'active' && worked(runId)) guard.slots.readmitJob(`${hub}/${runId}`);
  }
  function serveRuns() {
    started = true;
    for (const run of guard.list()) settle(run);
    stuck = setInterval(() => { for (const row of rows.values()) void row.checkStuck(); }, 60_000);
    stuck.unref();
  }
  async function close() {
    started = false;
    clearInterval(stuck);
    await Promise.all([...[...rows.values()].map(row => row.stop()), ...ending]);
    await guard.close();
  }
  return {
    guard, rows, life, runningCommand, answering: (runId: string) => answers.pending(runId).length > 0,
    start, stop, speak, admission: options.admission, goOn: resumed, recover, serve: serveRuns, close,
    find: (runId: string) => view(find(runId)),
    list: () => present().map(view),
    open: () => present().filter(runOpen).map(view),
    call: serve(runOptions, handlers), paths: Object.keys(handlers) as (keyof typeof handlers)[],
  };
}
