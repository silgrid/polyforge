import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText, spawnGrouped } from '@polyforge/kernel';
import type { Run, ScriptEnd, ToolDone } from '../model/run.ts';
import { nextLog } from './commands.ts';
import { append, evidence, handoff, handoffs, stamp, writeHandoffs, type Evidence, type Heads } from './records.ts';
import type { ScriptInput, ScriptLaunch, ScriptResult } from './script-run.ts';
import type { RunOptions, RunParts } from './step.ts';

type Job = { cause?: string; left?: true; kill?(): void; gone: PromiseWithResolvers<void>; ended: PromiseWithResolvers<void> };
type Launched = ScriptLaunch & { id: string; log: string; started: string; heads: Heads };

const entry = fileURLToPath(new URL('./script-run.ts', import.meta.url));
const reasons: Record<string, string> = { stopped: '被停下了', 'step.overtime': '超过了时长上限' };

export function scripts({ guard, log }: RunOptions, { dir: dirOf, heads, program }: Pick<RunParts, 'dir' | 'heads' | 'program'>) {
  const jobs = new Map<string, Job>();
  const files = ({ wi, step, round }: Run) => {
    const base = join(dirOf(wi), 'artifacts', 'scripts', `${step}@${round}`);
    return { launch: `${base}.json`, result: `${base}.result.json` };
  };

  async function start(before: Run, step: string, script: string, input: Pick<ScriptInput, 'params' | 'context'>, still: (now: Run) => void) {
    const { wi } = before, job: Job = { gone: Promise.withResolvers(), ended: Promise.withResolvers() };
    const [at, { workspace, env }] = await Promise.all([heads(before), program(before, step)]);
    const finish = () => {
      if (jobs.get(wi) === job) jobs.delete(wi);
      job.gone.resolve();
      job.ended.resolve();
    };
    let run: Run;
    try {
      run = await guard.apply(wi, { kind: 'tool.started', tool: 'script', step }, before, now => {
        still(now);
        jobs.set(wi, job);
      });
    } catch (error) {
      // Refused by what follows the ledger, the start is on record all the same.
      const now = guard.list().find(row => row.wi === wi);
      if (jobs.get(wi) !== job || now?.tool !== 'script') {
        finish();
        throw error;
      }
      run = now;
    }
    void work(job, run, script, { ...input, workspace }, at, env)
      .catch(error => log?.(`script ${step}@${run.round} of ${wi}: ${errorText(error)}`)).finally(finish);
    return { step, round: run.round };
  }

  async function work(job: Job, run: Run, path: string, input: Pick<ScriptInput, 'params' | 'context' | 'workspace'>, at: Heads, env: Record<string, string>) {
    const { wi, step } = run, dir = dirOf(wi), { launch, result } = files(run), lane = join(dir, 'lane');
    const last = handoffs(dir).at(-1);
    mkdirSync(join(launch, '..'), { recursive: true });
    const row: Launched = { ...nextLog(dir), started: new Date().toISOString(), heads: at, scripts: join(lane, 'scripts'), script: join(lane, path), result,
      input: { ...input, dir, ...(last && { last: { step: last.step, status: last.status, text: last.body, fields: last.header } }) } };
    writeFileSync(launch, JSON.stringify(row), { flush: true });
    let exit: string | undefined;
    if (!job.cause && !job.left) {
      const out = openSync(join(dir, row.log), 'a');
      let child;
      try { child = spawnGrouped(process.execPath, [entry, launch], { cwd: dir, env, stdio: ['ignore', out, out], timeoutMs: guard.budgetOf(wi, step), killMs: 2000, reap: true }); }
      finally { closeSync(out); }
      job.kill = child.stop;
      const { code, signal, error } = await child.ended;
      if (child.timedOut) job.cause ??= 'step.overtime';
      exit = error ? errorText(error) : signal ?? `退出码 ${code}`;
    }
    job.gone.resolve();
    if (!job.left) await guard.endTool(wi, run, now => settle(now, job.cause ?? 'no_result', exit)!);
  }

  function settle(run: Run, cause?: string, exit = ''): ToolDone | undefined {
    const { step, round } = run, dir = dirOf(run.wi), { launch, result } = files(run);
    const done: ScriptResult | undefined = existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) : undefined;
    if (!done && !cause) return;
    const { id, log, started, heads, script }: Launched = JSON.parse(readFileSync(launch, 'utf8'));
    const file = join(dir, log), written = readFileSync(file), output = written.toString().trimEnd().split('\n').slice(-20).join('\n');
    const { status, text, fields } = done ?? { status: 'fail' as const, text: `没跑完：${reasons[cause!] ?? `没交结果就退出了（${exit}）`}`, fields: {} };
    const end: ScriptEnd = { status, exit: status === 'done' ? 0 : 1, text, fields, log, output };
    if (!evidence(dir, { step }).some(row => row.round === round)) append(join(dir, 'evidence.jsonl'), { id, log, cwd: dir, argv: [script], label: step, ...stamp(run, heads), started,
      ended: (done ? statSync(result).mtime : new Date()).toISOString(), exit: end.exit, sha256: createHash('sha256').update(written).digest('hex') } satisfies Evidence);
    if (handoffs(dir).some(row => row.step === step && row.round === round)) writeHandoffs(dir);
    else handoff(dir, run, heads, { status, body: status === 'fail' && output ? `${text}\n\n日志 ${log} 的最后几行：\n\n${output}` : text }, fields);
    return { kind: 'tool.done', tool: 'script', ...(!done && { cause }), result: end };
  }

  async function stop(wi: string) {
    const job = jobs.get(wi);
    if (!job) return;
    job.cause ??= 'stopped';
    job.kill?.();
    await job.ended.promise;
  }
  async function leave(wi: string) {
    const job = jobs.get(wi);
    if (!job) return;
    job.left = true;
    job.kill?.();
    await job.gone.promise;
  }
  guard.onScript({ settle, leave });
  return { start, stop };
}
