import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LaneHeader, LaneStep, LaneTrial, LaneTrialRow, LaneTrialWords } from '@polyforge/contract';
import {
  parseTrial, runTrial as runEngineTrial, TRIAL_ID,
  type Guard, type TrialData, type TrialParts, type TrialPasses, type TrialSays, type TrialSession, type TrialStop,
} from '@polyforge/workflow/host';
import { ticketWords } from '../butler/words.ts';
import type { Tool } from '../guard/index.ts';
import { git } from '../taskrepo/index.ts';
import { ticketOnly } from '../ticket-only.ts';
import { planFor, ticketCheckOwe } from '../tools/check.ts';
import {
  checkMerge, repoLabel, staleHeads, ticketCheckFields, ticketFieldPass, ticketJudge, ticketOwes,
} from '../tools/done.ts';
import type { ToolOptions } from '../tools/index.ts';
import { rowVersion, stampOf } from '../tools/snapshot.ts';

const repo = 'code';
const identity = ['-c', 'user.name=trial', '-c', 'user.email=trial@localhost', '-c', 'commit.gpgsign=false'];
const conf = 'check=quick|fast|true\ncheck=all|full|true\n';

export const TICKET_TRIAL_WORDS: LaneTrialWords = {
  paths: { normal: '正常', rework: '返工', failed: '有一步失败', empty: '没东西可做' },
  engine: '真工单的检查',
  checked: '只查产出、证据、交接和合并、完成时的检查对不对得上。',
  unchecked: '说明文字、同步冲突、排队、发布和 PR 检查会不会过、收尾登记、项目里跳过的步骤、人工合并、权限、时限',
};

function defaultField(step: LaneStep, name: string, fallback: string): string {
  const rule = step.fields?.[name];
  if (rule?.pass?.[0]) return rule.pass[0];
  if (rule?.in?.length) return rule.in.find(value => !ticketFieldPass(name, value, step)) ?? rule.in[0]!;
  return fallback;
}

function failing(step: LaneStep, { status, red, handoff }: TrialSays, reviewOnly: boolean): boolean {
  if (status === 'fail' || !!red?.length) return true;
  return Object.entries(handoff ?? {}).some(([name, value]) => {
    const pass = step.fields?.[name]?.pass;
    if (pass) return !pass.includes(value);
    return name === 'verdict' && value !== 'merge' && (!reviewOnly || step.metric === 'review');
  });
}

async function openTicket(root: string, dir: string, guard: Guard): Promise<TrialSession> {
  const code = join(dir, 'repos', repo);
  const options = { guard, root, hub: TRIAL_ID, workItem: async () => ({ attrs: { wrap_report: {} } }) } as unknown as ToolOptions;
  const versions: string[] = [];
  const tip = () => versions.at(-1)!;
  let base = '';

  async function commit(path: string, text: string) {
    const file = join(code, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    await git(code, 'add', '-f', '.');
    await git(code, ...identity, 'commit', '-qm', 'trial');
    versions.push((await git(code, 'rev-parse', 'HEAD')).trim());
  }

  async function use(
    step: LaneStep,
    says: TrialSays,
    { row, stop, passes }: { row: LaneTrialRow; stop: TrialStop; passes: TrialPasses },
  ) {
    const tool = step.run.slice('tool:'.length) as Tool;
    const pending = tip() !== base;
    if (tool === 'merge') {
      if (!pending && row.path !== 'empty') return stop('extra', '走到合并时没有东西要合，合并检查等于没跑');
      if (!await passes(() => checkMerge(options, guard.get(TRIAL_ID), { step: step.id, repos: pending ? [repo] : [] }))) return false;
      if (pending) row.mergeChecks++;
    }
    await guard.apply(TRIAL_ID, { kind: 'tool.started', tool, step: step.id });
    if (says.status) {
      await guard.apply(TRIAL_ID, { kind: 'tool.done', tool, cause: 'trial' });
      return true;
    }
    if (tool === 'sync' && says.flags?.code !== false) {
      await commit('code.txt', `${versions.length}`);
      if (!says.flags?.code && !pending) base = tip();
    }
    const landed = tool === 'merge' && pending;
    await guard.apply(TRIAL_ID, {
      kind: 'tool.done',
      tool,
      result: { repos: [{ name: repo, head: tip(), ...(landed && { commit: tip() }) }] },
    });
    if (landed) base = tip();
    return true;
  }

  mkdirSync(code, { recursive: true });
  await git(code, 'init', '-q', '-b', 'trial');
  await commit('.polyforge/verify-scope.conf', conf);
  base = tip();

  return {
    lane: { repos: [{ name: repo, dir: code, branch: 'trial', target: 'main', base }] },
    cwd: code,
    evidenceExtra: { repo },
    stamp: stampOf,
    rowVersion,
    checkOwe: ticketCheckOwe,
    judge: ticketJudge,
    stale: staleHeads,
    where: repoLabel,
    owed: ticketOwes(options),
    words: ticketWords,
    evidenceCommands: async (run, runDir, step, label) => (await planFor(run, runDir, step, label))?.commands,
    beforeWork: async (_step, says) => {
      if (says.flags?.code) await commit('code.txt', `${versions.length}`);
    },
    use,
    readable: line => versions.reduce(
      (text, sha, i) => text.replace(new RegExp(` ?${sha.slice(0, 7)} ?`, 'g'), `第 ${i + 1} 版代码`),
      line,
    ),
  };
}

const plainTrial: TrialParts = {
  checkFields: ticketCheckFields,
  fieldPass: ticketFieldPass,
  defaultField: (step, name) => defaultField(step, name, step.metric === 'review' && name === 'verdict' ? 'merge' : 'trial'),
  failing: (step, says) => failing(step, says, true),
};

const ticketTrial: TrialParts = {
  flags: { session: ['code'], 'tool:sync': ['code'] },
  words: TICKET_TRIAL_WORDS,
  reworkWord: '返工',
  checkFields: ticketCheckFields,
  fieldPass: ticketFieldPass,
  defaultField: (step, name) => defaultField(step, name, name === 'verdict' ? 'merge' : 'trial'),
  failing: (step, says) => failing(step, says, false),
  noFailWhy: '这条路没有一步失败：至少一步写 status: fail、red，或 verdict 不是 merge',
  open: openTicket,
};

function hasCodeFlag(parsed: TrialData): boolean {
  return Object.values(parsed.paths).some(script =>
    script !== undefined && (
      ('items' in script && script.items.some(({ says }) => says.flags?.code !== undefined))
      || ('error' in script && script.flag === 'code')
    ),
  );
}

export async function runTrial({ header, trial }: { header: LaneHeader; trial?: string }): Promise<LaneTrial> {
  const ticketLane = ticketOnly.needs(header);
  if (trial === undefined) return runEngineTrial({ header }, ticketLane ? ticketTrial : plainTrial);
  const parsed = parseTrial(trial, header, ticketTrial.flags);
  const parts = ticketLane || hasCodeFlag(parsed) ? ticketTrial : plainTrial;
  return runEngineTrial({ header, trial: parsed }, parts);
}
