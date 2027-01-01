import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LANE_TRIAL_PATHS, scriptOf, type LaneHeader, type LaneStep, type LaneTrial, type LaneTrialPath, type LaneTrialRow } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { append, checkHandoff, freezeHeader, handoff, oweKey, parseTrial, type TrialItem, type TrialSays, type TrialScript } from '@polyforge/workflow/host';
import { Guard, Slots, type Run, type ScriptEnd, type Tool } from '../guard/index.ts';
import { git } from '../taskrepo/index.ts';
import { check, planFor } from '../tools/check.ts';
import { checkDone, checkMerge, ticketCheckFields, ticketFieldPass } from '../tools/done.ts';
import type { ToolOptions } from '../tools/index.ts';
import { stampOf } from '../tools/snapshot.ts';

const wi = 'trial', session = 'trial', repo = 'code';
const identity = ['-c', 'user.name=trial', '-c', 'user.email=trial@localhost', '-c', 'commit.gpgsign=false'];
const conf = 'check=quick|fast|true\ncheck=all|full|true\n';
function defaultField(step: LaneStep, name: string): string {
  const rule = step.fields?.[name];
  if (rule?.pass?.[0]) return rule.pass[0];
  if (rule?.in?.length) return rule.in.find(value => !ticketFieldPass(name, value, step)) ?? rule.in[0]!;
  return name === 'verdict' ? 'merge' : 'trial';
}

function failing(step: LaneStep, { status, red, handoff }: TrialSays): boolean {
  if (status === 'fail' || !!red?.length) return true;
  for (const [name, value] of Object.entries(handoff ?? {})) {
    const pass = step.fields?.[name]?.pass;
    if (pass ? !pass.includes(value) : name === 'verdict' && value !== 'merge') return true;
  }
  return false;
}

function put(root: string, path: string, text: string) {
  const file = join(root, path);
  mkdirSync(path.endsWith('/') ? file : dirname(file), { recursive: true });
  if (!path.endsWith('/')) writeFileSync(file, text);
}

async function walk(header: LaneHeader, { items, end }: { items: TrialItem[]; end: 'done' | 'ask' | 'fail' }, row: LaneTrialRow) {
  const root = await mkdtemp(join(tmpdir(), 'pf-trial-'));
  const dir = join(root, wi), code = join(dir, 'repos', repo);
  const guard = new Guard({
    root, hub: 'trial', bus: { publish() {} }, slots: new Slots({ job: 1, task: 1, heavy: 1 }), stepTimeoutMs: 3_600_000,
    stop: async () => {}, pendingwrites: { enqueue: async () => {} }, sessionMessages: () => [],
  });
  const options = { guard, root, hub: 'trial', workItem: async () => ({ attrs: { wrap_report: {} } }) } as unknown as ToolOptions;
  const versions: string[] = [];
  const tip = () => versions.at(-1)!;
  const stop = (kind: 'engine' | 'extra', ...why: string[]) => { row[kind].push(...why); return false; };

  async function commit(path: string, text: string) {
    put(code, path, text);
    await git(code, 'add', '-f', '.');
    await git(code, ...identity, 'commit', '-qm', 'trial');
    versions.push((await git(code, 'rev-parse', 'HEAD')).trim());
  }
  async function passes(run: () => Promise<unknown>) {
    try { await run(); return true; } catch (error) {
      if (!(error instanceof PfError) || error.code !== ERROR_CODES.ErrDaemonConflict) throw error;
      const readable = (line: string) => versions.reduce((text, sha, i) => text.replace(new RegExp(` ?${sha.slice(0, 7)} ?`, 'g'), `第 ${i + 1} 版代码`), line);
      return stop('engine', ...error.detail.split('\n').filter(line => line.startsWith('- 缺 ')).map(line => readable(line.slice(2))));
    }
  }

  async function move(step: LaneStep) {
    const run = guard.get(wi);
    const at = (id: string) => header.steps.findIndex(s => s.id === id);
    const from = header.steps[at(run.step)];
    const backward = !!from && at(step.id) < at(from.id);
    if (backward && !from.back?.includes(step.id)) return stop('extra', `流程图上没有这条返工箭头：${from.id} 的 back 里没有 ${step.id}`);
    const next = await guard.apply(wi, { kind: 'decision', action: backward && step.run === 'session' ? 'rework' : 'next', target: step.id, why: 'trial' }, run);
    return next.status === 'active' || stop('engine', `返工超过 ${header.max_rework ?? 2} 次，引擎停下`);
  }

  async function work(step: LaneStep, says: TrialSays) {
    const script = scriptOf(step);
    const run = await guard.apply(wi, script ? { kind: 'tool.started', tool: 'script', step: step.id } : { kind: 'step.started', step: step.id, session });
    if (says.code) await commit('code.txt', `${versions.length}`);
    const now = await stampOf(run);
    const owed = (step.owes ?? []).map(oweKey).filter(key => !says.missing?.includes(key));
    const names = (kind: string) => owed.filter(key => key.startsWith(`${kind}:`)).map(key => key.slice(kind.length + 1));
    for (const file of names('file')) put(dir, file, file.endsWith('.json') ? '{}' : 'trial\n');
    const red = script && says.status ? [step.id] : says.red ?? [];
    for (const label of new Set([...script ? [step.id] : names('evidence'), ...red])) {
      const planned = await planFor(run, dir, step.id, label);
      for (const { argv, cwd } of planned?.commands.length ? planned.commands : [{ argv: ['true'], cwd: code }]) {
        const failed = red.includes(label);
        append(join(dir, 'evidence.jsonl'), {
          id: `${step.id}@${run.round}`, step: step.id, round: run.round, ...(!script && { session }),
          ...now.extra, ...(now.version !== undefined && { version: now.version }), label, repo, argv, cwd, exit: failed ? 1 : 0, passed: !failed,
        });
      }
    }
    const fields = { ...Object.fromEntries(names('handoff').map(name => [name, defaultField(step, name)])), ...says.handoff };
    const input = { status: says.status ?? 'done' as const, body: 'trial' };
    let read: Record<string, string>;
    try {
      read = checkHandoff(input, fields, step.fields);
      ticketCheckFields(step, read);
    }
    catch (error) {
      if (!(error instanceof PfError)) throw error;
      return stop('extra', `${step.id} 的交接不合格式：${error.detail}（${Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join('，')}）`);
    }
    const hand = (active: Run) => handoff(dir, active, now, input, read);
    if (script) {
      await guard.endTool(wi, run, active => {
        hand(active);
        return { kind: 'tool.done', tool: 'script', result: { status: input.status, exit: says.status ? 1 : 0, text: 'trial', fields: read, log: '', output: '' } satisfies ScriptEnd };
      });
    } else await guard.handoff(wi, session, async active => hand(active));
    if (says.status) return true;
    const short = (await check(guard.get(wi), guard.ledger(wi), dir, step.id)).filter(({ status }) => status !== 'ok').map(({ owe }) => owe);
    return !short.length || stop('extra', `${step.id} 少交了 ${short.join('、')}，启动智能体按手册会退回去补`);
  }

  let base = '';
  async function use(step: LaneStep, says: TrialSays) {
    const tool = step.run.slice('tool:'.length) as Tool;
    const pending = tip() !== base;
    if (tool === 'merge') {
      if (!pending && row.path !== 'empty') return stop('extra', '走到合并时没有东西要合，合并检查等于没跑');
      if (!await passes(() => checkMerge(options, guard.get(wi), { step: step.id, repos: pending ? [repo] : [] }))) return false;
      if (pending) row.mergeChecks++;
    }
    await guard.apply(wi, { kind: 'tool.started', tool, step: step.id });
    if (says.status) { await guard.apply(wi, { kind: 'tool.done', tool, cause: 'trial' }); return true; }
    if (tool === 'sync' && says.code !== false) {
      await commit('code.txt', `${versions.length}`);
      if (!says.code && !pending) base = tip();
    }
    const landed = tool === 'merge' && pending;
    await guard.apply(wi, { kind: 'tool.done', tool, result: { repos: [{ name: repo, head: tip(), ...(landed && { commit: tip() }) }] } });
    if (landed) base = tip();
    return true;
  }

  async function play() {
    for (const { step: id, says } of items) {
      const step = header.steps.find(s => s.id === id)!;
      if (!await move(step)) return;
      row.steps.push(id);
      if (!await (step.run === 'session' || scriptOf(step) ? work(step, says) : use(step, says))) return;
    }
    row.end = end;
    if (end === 'done') await passes(() => checkDone(options, { wi, why: 'trial' }));
    else if (row.path === 'normal' || row.path === 'rework') stop('extra', `这条路要走到完成，不能停在 ${end}`);
    if (row.path === 'rework' && !guard.get(wi).rework) stop('extra', '这条路没有返工：要有一步往回走到会话步骤');
    if (row.path === 'failed' && !items.some(({ step: id, says }) => failing(header.steps.find(s => s.id === id)!, says))) {
      stop('extra', '这条路没有一步失败：至少一步写 status: fail、red，或 verdict 不是 merge');
    }
  }

  try {
    mkdirSync(code, { recursive: true });
    await git(code, 'init', '-q', '-b', 'trial');
    await commit('.polyforge/verify-scope.conf', conf);
    base = tip();
    await guard.open(wi, { project: 'trial', header: freezeHeader(header), repos: [{ name: repo, dir: code, branch: 'trial', target: 'main', base }], lane_pin: {} }, {});
    await play();
  } finally {
    await guard.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function trialRow(header: LaneHeader, path: LaneTrialPath, script: TrialScript): Promise<LaneTrialRow> {
  const row: LaneTrialRow = { path, status: 'pass', steps: [], engine: [], extra: [], mergeChecks: 0 };
  if ('error' in script) return { ...row, status: 'fail', ...(script.at !== undefined && { at: script.at }), extra: [script.error] };
  if ('reason' in script) {
    const sessions = header.steps.filter(s => s.run === 'session').map(s => s.id);
    const back = path === 'rework' && header.steps.find(s => s.back?.some(id => sessions.includes(id)));
    const why = path === 'normal' ? '正常这条路不能写不适用' : back ? `${back.id} 能退回会话步骤，返工这条路不能写不适用` : undefined;
    return { ...row, reason: script.reason, status: why ? 'fail' : 'na', extra: why ? [why] : [] };
  }
  await walk(header, script, row);
  if (row.engine.length || row.extra.length) { row.status = 'fail'; row.at = row.steps.at(-1); }
  return row;
}

export async function runTrial({ header, trial }: { header: LaneHeader; trial?: string }): Promise<LaneTrial> {
  if (trial === undefined) return { ok: false, missing: true, paths: [], problems: [] };
  const { paths: scripts, problems } = parseTrial(trial, header, { 'tool:sync': ['code'] });
  const names = (Object.keys(LANE_TRIAL_PATHS) as LaneTrialPath[]).filter(name => scripts[name]);
  const paths = await Promise.all(names.map(name => trialRow(header, name, scripts[name]!)));
  const read = Object.values(scripts);
  if (read.length && !read.some(script => 'error' in script)) {
    const reached = new Set(read.flatMap(script => 'items' in script ? script.items.map(item => item.step) : []));
    problems.push(...header.steps.filter(s => !reached.has(s.id)).map(s => `没有一条路走到 ${s.id}`));
  }
  return { ok: !problems.length && paths.every(({ status }) => status !== 'fail'), missing: false, paths, problems };
}
