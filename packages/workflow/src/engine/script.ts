import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import {
  closeSync, createReadStream, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  actionOf, scriptOf,
  type LaneActionMeta, type LaneStep, type ScriptProgress, type ScriptRecordLog, type ScriptRecordView,
} from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import { errorText, PfError, processStart, spawnGrouped, stopGroup, write } from '@polyforge/kernel';
import { lastRound, type LedgerEntry, type Run, type ScriptEnd, type ToolDone } from '../model/run.ts';
import type { InlineAction, RegisteredAction } from './actions.ts';
import { nextLog, type Commands } from './commands.ts';
import { checkScriptOwes, inputFacts, resolveInputs } from './inputs.ts';
import {
  append, checkHandoff, evidence, handoff, handoffs, passed, replaceRows, rows, stamp, writeHandoffs,
  type Evidence, type Handoff, type VersionMark,
} from './records.ts';
import type { ScriptHostMessage, ScriptInput, ScriptLaunch, ScriptRequest } from './script-run.ts';
import { laneHeader } from './snapshot.ts';
import type { RunOptions, RunParts, StepSettings } from './step.ts';

type Cut = { cause: 'stopped' | 'step.overtime' | 'no_result' | 'station_restart' | 'script_error'; text?: string };
type SavedResult = Partial<Cut> & { value?: any; mark?: VersionMark };
type Job = { result: string; left?: true; kill?(): void; gone: PromiseWithResolvers<void>; ended: PromiseWithResolvers<void> };
type Launched = ScriptLaunch & { id: string; log: string; started: string; pgid?: number; start?: string; mark?: VersionMark };

const entry = fileURLToPath(new URL('./script-run.ts', import.meta.url));
const reasons: Partial<Record<Cut['cause'], string>> = {
  stopped: '被停下了',
  'step.overtime': '超过了时长上限',
  script_error: '脚本报错了',
};
export const SCRIPT_LOG_TAIL_BYTES = 8192;
export const SCRIPT_LOG_TAIL_LINES = 20;

function formatLogTail(tail: Buffer, byBytes: boolean): { output: string; truncated: boolean } {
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

function readLaunched(dir: string, step: string, round: number): Launched | undefined {
  const file = join(dir, 'scripts', `${step}@${round}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as Launched;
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

// The result file is what a script came to, and the first to link it decides: the script with what it returned, or the host with why it cut it short.
function claim(result: string, cut: Cut) {
  const own = `${result}.host`;
  writeFileSync(own, JSON.stringify(cut), { flush: true });
  try { linkSync(own, result); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  finally { rmSync(own); }
}

function stopJob({ result, kill }: Job, cause: Cut['cause']) {
  claim(result, { cause });
  kill?.();
}

function sendMessage(child: ChildProcess, message: ScriptHostMessage) {
  if (!child.connected) return;
  try { child.send(message, () => {}); } catch {}
}

function upsertStepEvidence(dir: string, stepEvidence: Evidence) {
  const file = join(dir, 'evidence.jsonl');
  const all = rows<Evidence>(file);
  const idx = all.findIndex(row => row.step === stepEvidence.step && row.id === stepEvidence.id);
  if (idx < 0) {
    append(file, stepEvidence);
    return;
  }
  const existing = all[idx]!;
  if (existing.exit !== stepEvidence.exit || existing.passed !== stepEvidence.passed || existing.version !== stepEvidence.version) {
    all[idx] = stepEvidence;
    replaceRows(file, all);
  }
}

function upsertStepHandoff(
  dir: string,
  run: Run,
  at: VersionMark,
  input: { status: ScriptEnd['status']; body: string },
  fields: Record<string, string>,
) {
  const file = join(dir, 'handoffs.jsonl');
  const all = handoffs(dir);
  const idx = all.findIndex(row => row.step === run.step && row.round === run.round);
  if (idx < 0) {
    handoff(dir, run, at, input, fields);
    return;
  }
  const existing = all[idx]!;
  if (existing.status !== input.status || existing.body !== input.body) {
    const updated: Handoff = { ...stamp(run, at), at: existing.at, status: input.status, header: fields, body: input.body };
    all[idx] = updated;
    replaceRows(file, all);
  }
  writeHandoffs(dir);
}

function isInlineExecutable(action: RegisteredAction | undefined): action is InlineAction {
  return Boolean(action && action.mode === 'inline' && 'run' in action && typeof action.run === 'function');
}

export function checkStepActions(steps: readonly LaneStep[], actions: Readonly<Record<string, LaneActionMeta>>): void {
  for (const step of steps) {
    const tool = actionOf(step);
    if (tool && tool !== 'script' && !Object.hasOwn(actions, tool)) {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `步骤 ${step.id} 使用的动作 ${tool} 当前业务没有提供`);
    }
    for (const name of step.actions ?? []) {
      const action = name === 'script' || !Object.hasOwn(actions, name) ? undefined : actions[name];
      if (!action) {
        throw new PfError(ERROR_CODES.ErrDaemonConflict, `步骤 ${step.id} 声明的动作 ${name} 当前业务没有提供`);
      }
      if (action.alone) {
        throw new PfError(
          ERROR_CODES.ErrDaemonConflict,
          `步骤 ${step.id} 声明的动作 ${name} 要独占整次运行，只能整步使用（run: tool:${name}），不能在脚本里调用`,
        );
      }
    }
  }
}

type ScriptParts = Pick<RunParts, 'dir' | 'stamp' | 'checkFields' | 'program' | 'actions'>;

export function scripts(
  { guard, log }: RunOptions,
  { dir: dirOf, stamp: markOf, checkFields, program, actions: rawActions }: ScriptParts,
  cmds: Pick<Commands, 'begin' | 'end' | 'cleanup'>,
) {
  const jobs = new Map<string, Job>();
  const files = ({ wi: runId, step, round }: Run) => {
    const base = join(dirOf(runId), 'scripts', `${step}@${round}`);
    return { launch: `${base}.json`, result: `${base}.result.json`, calls: `${base}.calls.jsonl` };
  };

  function prepare(run: Run, path: string, input: Pick<ScriptInput, 'params' | 'inputs' | 'context' | 'workspace'>, at: VersionMark) {
    const dir = dirOf(run.wi);
    const { launch, result, calls } = files(run);
    const lane = join(dir, 'lane');
    const last = handoffs(dir).at(-1);
    mkdirSync(join(launch, '..'), { recursive: true });
    rmSync(result, { force: true });
    rmSync(calls, { force: true });
    const row: Launched = {
      ...nextLog(dir),
      started: new Date().toISOString(),
      mark: at,
      scripts: join(lane, 'scripts'),
      script: join(lane, path),
      result,
      input: {
        ...input,
        dir,
        ...(last && { last: { step: last.step, status: last.status, text: last.body, fields: last.header } }),
      },
    };
    write(launch, Buffer.from(JSON.stringify(row)), 0o644);
    return result;
  }

  async function invokeAction(run: Run, actionName: string, input: unknown, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `步骤 ${run.step} 已停止，不再执行动作 ${actionName}`);
    }
    const name = typeof actionName === 'string' ? actionName.trim() : '';
    if (!name) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'call 需要非空动作名');
    const spec = laneHeader(run.lane).steps.find(({ id }) => id === run.step);
    if (!spec?.actions?.includes(name)) {
      throw new PfError(ERROR_CODES.ErrDaemonForbidden, `步骤 ${run.step} 没有在 actions 里声明动作 ${name}`);
    }
    const raw = name === 'script' ? undefined : rawActions?.[name];
    const registered = name === 'script' ? undefined : guard.action(name);
    const target = raw ?? (isInlineExecutable(registered) ? registered : undefined);
    if (!target) {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `当前业务没有提供动作 ${name}`);
    }
    if (target.alone) {
      throw new PfError(
        ERROR_CODES.ErrDaemonConflict,
        `动作 ${name} 要独占整次运行，只能整步使用（run: tool:${name}），不能在脚本里调用`,
      );
    }
    const started = new Date().toISOString();
    const { calls } = files(run);
    try {
      const result = target.mode === 'inline'
        ? await target.run({ run, step: run.step, input, stopped: [], prepared: undefined, signal })
        : await target.run({ run, step: run.step, input, stopped: [], signal });
      append(calls, {
        action: name,
        ...(input !== undefined && { input }),
        ...(result !== undefined && { result }),
        started,
        ended: new Date().toISOString(),
      });
      return result;
    } catch (error) {
      append(calls, {
        action: name,
        ...(input !== undefined && { input }),
        error: error instanceof PfError ? error.detail : errorText(error),
        started,
        ended: new Date().toISOString(),
      });
      throw error;
    }
  }

  async function handleRequest(run: Run, owner: string, message: ScriptRequest, signal: AbortSignal): Promise<unknown> {
    if (message.op === 'record.begin') {
      const { id: _id, op: _op, ...beginInput } = message;
      return cmds.begin(run, owner, beginInput, signal);
    }
    if (message.op === 'record.end') {
      return cmds.end(run, owner, { id: message.commandId, exit: message.exit });
    }
    if (message.op === 'records') {
      return evidence(dirOf(run.wi));
    }
    if (message.op === 'call') {
      return invokeAction(run, message.action, message.input, signal);
    }
    if (message.op === 'stamp') {
      return await markOf?.(run) ?? {};
    }
    throw new Error('Unknown script request');
  }

  function attachChannel(
    child: ChildProcess,
    run: Run,
    owner: string,
    signal: AbortSignal,
    inflight: Set<Promise<unknown>>,
  ) {
    child.on('message', (raw: unknown) => {
      const message = raw as ScriptRequest;
      const task = handleRequest(run, owner, message, signal).then(
        value => sendMessage(child, { id: message.id, ok: true, value }),
        error => sendMessage(child, { id: message.id, ok: false, error: error instanceof PfError ? error.detail : errorText(error) }),
      );
      if (message.op === 'call') {
        inflight.add(task);
        void task.finally(() => inflight.delete(task));
      }
    });
  }

  async function start(
    before: Run,
    step: string,
    script: string,
    input: Pick<ScriptInput, 'context'>,
    still: () => void,
    signal?: AbortSignal,
  ) {
    const { wi: runId } = before;
    const [at, { workspace, env }] = await Promise.all([markOf?.(before) ?? Promise.resolve({}), program(before, step)]);
    let job: Job | undefined;
    let run: Run;
    const finish = () => {
      if (!job) return;
      if (jobs.get(runId) === job) jobs.delete(runId);
      job.gone.resolve();
      job.ended.resolve();
    };
    try {
      run = await guard.apply(runId, { kind: 'tool.started', tool: 'script', step }, before, now => {
        still();
        signal?.throwIfAborted();
        if (guard.slots.snapshot().paused) throw new PfError(ERROR_CODES.ErrDaemonConflict, 'Host is paused');
        const header = laneHeader(now.lane);
        const stepSettings = (now.settings as StepSettings).step?.[step];
        if (stepSettings?.skip) {
          throw new PfError(ERROR_CODES.ErrDaemonConflict, `设置里跳过了步骤 ${step}，不派它；按跳过处理，接着往下走`);
        }
        const params = { ...header.params, ...stepSettings?.params };
        const spec = header.steps.find(({ id }) => id === step);
        checkStepActions(spec ? [spec] : [], guard.actions());
        const resolved = resolveInputs(inputFacts(guard, now, dirOf(runId)), spec, params);
        const payload = { ...input, params, ...(resolved && { inputs: resolved }), workspace };
        const result = prepare({ ...now, step, round: now.round + 1 }, script, payload, at);
        job = { result, gone: Promise.withResolvers(), ended: Promise.withResolvers() };
        jobs.set(runId, job);
      });
    } catch (error) {
      // Refused by what follows the ledger, the start is on record all the same.
      const now = guard.list().find(row => row.wi === runId);
      if (!job || jobs.get(runId) !== job || now?.tool !== 'script') {
        finish();
        throw error;
      }
      run = now;
    }
    void work(job!, run, env).catch(error => log?.(`script ${step}@${run.round} of ${runId}: ${errorText(error)}`)).finally(finish);
    return { step, round: run.round };
  }

  async function work(job: Job, run: Run, env: Record<string, string>) {
    const { wi: runId, step, round } = run;
    const dir = dirOf(runId);
    const { launch } = files(run);
    const launched: Launched = JSON.parse(readFileSync(launch, 'utf8'));
    const left = guard.budgetOf(runId, step) - (Date.now() - Date.parse(launched.started));
    if (left <= 0) stopJob(job, 'step.overtime');
    const owner = `script:${runId}:${step}:${round}`;
    const ipcAbort = new AbortController();
    const inflight = new Set<Promise<unknown>>();
    let end = '';
    if (!existsSync(job.result)) {
      let child: ReturnType<typeof spawnGrouped> | undefined;
      try {
        const out = openSync(join(dir, launched.log), 'a');
        try {
          child = spawnGrouped(process.execPath, [entry, launch], {
            cwd: dir, env, stdio: ['ignore', out, out, 'ipc'], killMs: 2000, reap: true,
          });
        } finally {
          closeSync(out);
        }
        if (child.child.pid) {
          launched.pgid = child.child.pid;
          const procStart = processStart(child.child.pid);
          if (procStart) launched.start = procStart;
          write(launch, Buffer.from(JSON.stringify(launched)), 0o644);
        }
        attachChannel(child.child, run, owner, ipcAbort.signal, inflight);
        job.kill = () => {
          ipcAbort.abort();
          child!.stop();
        };
        sendMessage(child.child, { op: 'start' });
        const late = setTimeout(stopJob, left, job, 'step.overtime');
        const { code, signal, error } = await child.ended;
        clearTimeout(late);
        end = error ? errorText(error) : signal ?? `退出码 ${code}`;
      } catch (error) {
        child?.stop();
        await child?.ended;
        end = errorText(error);
      } finally {
        ipcAbort.abort();
        while (inflight.size) await Promise.allSettled([...inflight]);
        cmds.cleanup(owner);
      }
      claim(job.result, { cause: 'no_result', text: end });
    }
    job.gone.resolve();
    if (!job.left) await guard.endTool(runId, run, settle);
  }

  function read(run: Run, result: string): Pick<ScriptEnd, 'status' | 'text' | 'fields'> & { cause?: Cut['cause']; mark?: VersionMark } {
    const fail = (text: string) => ({ status: 'fail' as const, text, fields: {} });
    const { cause, text: end, value, mark }: SavedResult = JSON.parse(readFileSync(result, 'utf8'));
    if (cause === 'script_error') return { cause, ...fail(`没跑完：脚本报错了（${end}）`), mark };
    if (cause) return { cause, ...fail(`没跑完：${reasons[cause] ?? `没交结果就退出了（${end}）`}`), mark };
    try {
      const { status, text, fields } = value ?? {};
      const spec = laneHeader(run.lane).steps.find(({ id }) => id === run.step);
      const checked = checkHandoff({ status, body: text }, fields, spec?.fields);
      checkFields?.(spec, checked);
      return { status, text, fields: checked, mark };
    } catch (error) {
      const detail = error instanceof PfError ? error.detail : errorText(error);
      return {
        ...fail(`返回的结果不能当交接（${detail}）：status 写 done、fail 或 ask，text 写一段话，fields 每个值写一行文字、数字或真假`),
        mark,
      };
    }
  }

  async function settle(run: Run): Promise<ToolDone | undefined> {
    const { step } = run;
    const dir = dirOf(run.wi);
    const { launch, result } = files(run);
    if (!existsSync(result)) return;
    const parsed = read(run, result);
    const { cause, mark: endMark } = parsed;
    let { status, text, fields } = parsed;
    if (cause === 'station_restart') return;
    if (!cause && status === 'done') {
      const spec = laneHeader(run.lane).steps.find(({ id }) => id === step);
      const missing = checkScriptOwes(run, dir, spec, fields);
      if (missing.length) {
        status = 'fail';
        text = `脚本说做完了，但欠的输出不全：${missing.join('；')}`;
      }
    }
    const { id, log, started, mark: startMark, script }: Launched = JSON.parse(readFileSync(launch, 'utf8'));
    const at: VersionMark = endMark ?? startMark ?? {};
    const hash = createHash('sha256');
    let tail = Buffer.alloc(0);
    let totalBytes = 0;
    if (existsSync(join(dir, log))) {
      for await (const chunk of createReadStream(join(dir, log))) {
        hash.update(chunk);
        totalBytes += chunk.length;
        tail = Buffer.concat([tail, chunk]).subarray(-SCRIPT_LOG_TAIL_BYTES);
      }
    }
    const { output } = formatLogTail(tail, totalBytes > SCRIPT_LOG_TAIL_BYTES);
    const end: ScriptEnd = { status, exit: status === 'done' ? 0 : 1, text, fields, log, output };
    const stepEvidence: Evidence = {
      id, log, cwd: dir, argv: [script], label: step, ...stamp(run, at), started,
      ended: statSync(result).mtime.toISOString(), exit: end.exit, passed: end.exit === 0,
      synthetic: true, sha256: hash.digest('hex'),
    };
    upsertStepEvidence(dir, stepEvidence);
    const body = status === 'fail' && output ? `${text}\n\n日志 ${log} 的最后几行：\n\n${output}` : text;
    upsertStepHandoff(dir, run, at, { status, body }, fields);
    return { kind: 'tool.done', tool: 'script', ...(cause && { cause }), result: end };
  }

  async function recover(run: Run): Promise<ToolDone | undefined> {
    const { launch, result } = files(run);
    if (!existsSync(result)) claim(result, { cause: 'station_restart' });
    if (existsSync(launch)) {
      const { pgid, start }: Launched = JSON.parse(readFileSync(launch, 'utf8'));
      if (pgid && start) await stopGroup(pgid, start);
    }
    return settle(run);
  }

  async function stop(runId: string) {
    const job = jobs.get(runId);
    if (!job) return;
    stopJob(job, 'stopped');
    await job.ended.promise;
  }

  async function leave(runId: string) {
    const job = jobs.get(runId);
    if (!job) return;
    job.left = true;
    stopJob(job, 'station_restart');
    await job.gone.promise;
  }
  return { start, stop, settle: recover, leave };
}
