import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LaneHeader, LaneStep, LaneTrial, LaneTrialRow } from '@polyforge/contract';
import {
  checkHandoff, freezeHeader, runTrial as runEngineTrial, TRIAL_ID,
  type TrialParts, type TrialPasses, type TrialSays, type TrialSession, type TrialStop,
} from '@polyforge/workflow/host';
import { Guard, Slots, type Tool } from '../guard/index.ts';
import { git } from '../taskrepo/index.ts';
import { ticketOnly } from '../ticket-only.ts';
import { check, planFor } from '../tools/check.ts';
import { checkDone, checkMerge } from '../tools/done.ts';
import type { ToolOptions } from '../tools/index.ts';
import { heads } from '../tools/snapshot.ts';

const repo = 'code';
const identity = ['-c', 'user.name=trial', '-c', 'user.email=trial@localhost', '-c', 'commit.gpgsign=false'];
const conf = 'check=quick|fast|true\ncheck=all|full|true\n';
const failing = ({ status, red, handoff }: TrialSays) =>
  status === 'fail' || !!red?.length || (!!handoff?.verdict && handoff.verdict !== 'merge');

async function openTicket(root: string, dir: string, header: LaneHeader): Promise<TrialSession> {
  const code = join(dir, 'repos', repo);
  const guard = new Guard({
    root, hub: TRIAL_ID, bus: { publish() {} }, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stepTimeoutMs: 3_600_000, stop: async () => {}, pendingwrites: { enqueue: async () => {} }, sessionMessages: () => [],
  });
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
  await guard.open(TRIAL_ID, {
    project: TRIAL_ID,
    header: freezeHeader(header),
    repos: [{ name: repo, dir: code, branch: 'trial', target: 'main', base }],
    lane_pin: {},
  }, {});

  return {
    guard,
    beforeWork: async (_step, says) => {
      if (says.flags?.code) await commit('code.txt', `${versions.length}`);
    },
    heads,
    evidence: async (run, step, label) => {
      const planned = await planFor(run, dir, step.id, label);
      const commands = planned?.commands.length ? planned.commands : [{ argv: ['true'], cwd: code }];
      return commands.map(({ argv, cwd }) => ({ argv, cwd, extra: { repo } }));
    },
    checkStep: (run, stepId) => check(run, guard.ledger(TRIAL_ID), dir, stepId),
    use,
    checkDone: () => checkDone(options, { wi: TRIAL_ID, why: TRIAL_ID }),
    readable: line => versions.reduce(
      (text, sha, i) => text.replace(new RegExp(` ?${sha.slice(0, 7)} ?`, 'g'), `第 ${i + 1} 版代码`),
      line,
    ),
  };
}

const ticketTrial: TrialParts = {
  flags: { session: ['code'], 'tool:sync': ['code'] },
  failing,
  noFailWhy: '这条路没有一步失败：至少一步写 status: fail、red，或 verdict 不是 merge',
  defaultField: name => name === 'verdict' ? 'merge' : 'trial',
  checkHandoff: (step, input, fields) => checkHandoff(input, fields, step.metric),
  open: openTicket,
};

export async function runTrial(lane: { header: LaneHeader; trial?: string }): Promise<LaneTrial> {
  return ticketOnly.needs(lane.header) ? runEngineTrial(lane, ticketTrial) : runEngineTrial(lane);
}
