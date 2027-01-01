import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from '@polyforge/contract/host';
import { errorText, PfError, spawnGrouped } from '@polyforge/kernel';
import type { Run, ScriptEnd, ToolDone } from '../model/run.ts';
import { nextLog } from './commands.ts';
import { append, checkHandoff, evidence, handoff, handoffs, stamp, writeHandoffs, type Evidence, type VersionMark } from './records.ts';
import type { ScriptInput, ScriptLaunch } from './script-run.ts';
import { laneHeader } from './snapshot.ts';
import type { RunOptions, RunParts } from './step.ts';

type Cut = { cause: 'stopped' | 'step.overtime' | 'no_result' | 'station_restart'; text?: string };
type Job = { result: string; left?: true; kill?(): void; gone: PromiseWithResolvers<void>; ended: PromiseWithResolvers<void> };
type Launched = ScriptLaunch & { id: string; log: string; started: string; mark?: VersionMark; heads?: Record<string, unknown> };

const entry = fileURLToPath(new URL('./script-run.ts', import.meta.url));
const reasons: Partial<Record<Cut['cause'], string>> = { stopped: '被停下了', 'step.overtime': '超过了时长上限' };
const tailBytes = 8192, tailLines = 20;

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

export function scripts(
  { guard, log }: RunOptions,
  { dir: dirOf, stamp: markOf, checkFields, program }: Pick<RunParts, 'dir' | 'stamp' | 'checkFields' | 'program'>,
) {
  const jobs = new Map<string, Job>();
  const files = ({ wi: runId, step, round }: Run) => {
    const base = join(dirOf(runId), 'scripts', `${step}@${round}`);
    return { launch: `${base}.json`, result: `${base}.result.json` };
  };

  function prepare(run: Run, path: string, input: Pick<ScriptInput, 'params' | 'context' | 'workspace'>, at: VersionMark) {
    const dir = dirOf(run.wi), { launch, result } = files(run), lane = join(dir, 'lane'), last = handoffs(dir).at(-1);
    mkdirSync(join(launch, '..'), { recursive: true });
    rmSync(result, { force: true });
    const row: Launched = { ...nextLog(dir), started: new Date().toISOString(), mark: at, heads: (at.extra?.heads ?? {}) as Record<string, unknown>,
      scripts: join(lane, 'scripts'), script: join(lane, path), result,
      input: { ...input, dir, ...(last && { last: { step: last.step, status: last.status, text: last.body, fields: last.header } }) } };
    writeFileSync(launch, JSON.stringify(row), { flush: true });
    return result;
  }

  async function start(before: Run, step: string, script: string, input: Pick<ScriptInput, 'params' | 'context'>, still: () => void, signal?: AbortSignal) {
    const { wi: runId } = before;
    const [at, { workspace, env }] = await Promise.all([markOf?.(before) ?? Promise.resolve({}), program(before, step)]);
    let job: Job | undefined, run: Run;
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
        const result = prepare({ ...now, step, round: now.round + 1 }, script, { ...input, workspace }, at);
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
    const { wi: runId, step } = run, dir = dirOf(runId), { launch } = files(run);
    const { log: name, started }: Launched = JSON.parse(readFileSync(launch, 'utf8'));
    const left = guard.budgetOf(runId, step) - (Date.now() - Date.parse(started));
    if (left <= 0) stopJob(job, 'step.overtime');
    let end = '';
    if (!existsSync(job.result)) {
      try {
        const out = openSync(join(dir, name), 'a');
        let child;
        try { child = spawnGrouped(process.execPath, [entry, launch], { cwd: dir, env, stdio: ['ignore', out, out], killMs: 2000, reap: true }); }
        finally { closeSync(out); }
        job.kill = child.stop;
        const late = setTimeout(stopJob, left, job, 'step.overtime');
        const { code, signal, error } = await child.ended;
        clearTimeout(late);
        end = error ? errorText(error) : signal ?? `退出码 ${code}`;
      } catch (error) { end = errorText(error); }
      claim(job.result, { cause: 'no_result', text: end });
    }
    job.gone.resolve();
    if (!job.left) await guard.endTool(runId, run, settle);
  }

  function read(run: Run, result: string): Pick<ScriptEnd, 'status' | 'text' | 'fields'> & { cause?: Cut['cause'] } {
    const fail = (text: string) => ({ status: 'fail' as const, text, fields: {} });
    const { cause, text: end, value }: Cut & { value?: any } = JSON.parse(readFileSync(result, 'utf8'));
    if (cause) return { cause, ...fail(`没跑完：${reasons[cause] ?? `没交结果就退出了（${end}）`}`) };
    try {
      const { status, text, fields } = value ?? {};
      const spec = laneHeader(run.lane).steps.find(({ id }) => id === run.step);
      const checked = checkHandoff({ status, body: text }, fields, spec?.fields);
      checkFields?.(spec, checked);
      return { status, text, fields: checked };
    } catch (error) {
      return fail(`返回的结果不能当交接（${error instanceof PfError ? error.detail : errorText(error)}）：status 写 done、fail 或 ask，text 写一段话，fields 每个值写一行文字、数字或真假`);
    }
  }

  async function settle(run: Run): Promise<ToolDone | undefined> {
    const { step, round } = run, dir = dirOf(run.wi), { launch, result } = files(run);
    if (!existsSync(result)) return;
    const { cause, status, text, fields } = read(run, result);
    if (cause === 'station_restart') return;
    const { id, log, started, mark, heads, script }: Launched = JSON.parse(readFileSync(launch, 'utf8'));
    // Older launch files carry heads without mark; delete once no such runs remain.
    const at: VersionMark = mark ?? (heads ? { extra: { heads } } : {});
    const hash = createHash('sha256');
    let tail = Buffer.alloc(0);
    if (existsSync(join(dir, log))) for await (const chunk of createReadStream(join(dir, log))) {
      hash.update(chunk);
      tail = Buffer.concat([tail, chunk]).subarray(-tailBytes);
    }
    const output = tail.toString().replace(/^\uFFFD+/, '').trimEnd().split('\n').slice(-tailLines).join('\n');
    const end: ScriptEnd = { status, exit: status === 'done' ? 0 : 1, text, fields, log, output };
    if (!evidence(dir, { step }).some(row => row.round === round)) {
      append(join(dir, 'evidence.jsonl'), {
        id, log, cwd: dir, argv: [script], label: step, ...stamp(run, at), started,
        ended: statSync(result).mtime.toISOString(), exit: end.exit, passed: end.exit === 0, sha256: hash.digest('hex'),
      } satisfies Evidence);
    }
    if (handoffs(dir).some(row => row.step === step && row.round === round)) writeHandoffs(dir);
    else handoff(dir, run, at, { status, body: status === 'fail' && output ? `${text}\n\n日志 ${log} 的最后几行：\n\n${output}` : text }, fields);
    return { kind: 'tool.done', tool: 'script', ...(cause && { cause }), result: end };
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
  guard.onScript({ settle, leave });
  return { start, stop };
}
