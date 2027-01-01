import { LANE_TRIAL_FILE, laneTrialWords, type LaneTrial } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';

export type Usage = { input: number; cache_read: number; cache_write: number; output: number };
export type Counted = { count: number; tickets: string[] } & Record<string, unknown>;
export type StatsBlock = {
  tickets: number;
  final: { done: number; parked: number; failed: number };
  parked: { tickets: number; by_kind: Counted[] };
  failed: { tickets: number; by_kind: Counted[] };
  first_pass: { yes: number; no: number; unknown: number; rate: number | null };
  rework: { '0': number; '1': number; '2': number; '3+': number; exhausted: number };
  step_failures: Counted[];
  durations: { step: string; n: number; median_s: number | null; p90_s: number | null }[];
  tokens: { tickets_known: number; total: Usage };
};
export type Finding = { id: string; kind: string; key: string; count: number; tickets: string[]; metric: string; text: string };
export type Suggestion = { finding: string; problem: string; change: string; metric: string; expected: string;
  evidence: { kind: string; key: string; count: number; tickets: string[] } };
export type LaneAnalysis = {
  id: string; project: string; lane: string; version: string | null; all_projects: boolean; since: string; until: string; created_at: string;
  state: 'running' | 'done' | 'failed'; verdict: 'insufficient' | 'none' | 'ask'; rows: number; truncated: boolean;
  stats: { tickets: number; versions: string[]; overall: StatsBlock; by_version: Record<string, StatsBlock> };
  findings: Finding[]; suggestions: Suggestion[]; dropped: number; error: string;
};
export type AnalysisRow = { id: string; version: string | null; created_at: string; state: LaneAnalysis['state']; verdict: LaneAnalysis['verdict'];
  rows: number; suggestions: number };
export type AnalysisPlace = { profile: string; project: string };

function analysisOf(value: Record<string, unknown>): LaneAnalysis {
  const row = value as Omit<LaneAnalysis, 'findings' | 'suggestions' | 'error'> & Partial<LaneAnalysis>;
  return { ...row, findings: row.findings ?? [], suggestions: row.suggestions ?? [], error: row.error ?? '' };
}

const placeQuery = (place: AnalysisPlace, extra: Record<string, string> = {}) =>
  new URLSearchParams({ profile: place.profile, ...extra }).toString();

export async function startAnalysis(place: AnalysisPlace, input: { lane: string; version?: string; allProjects?: boolean; since?: string }):
  Promise<LaneAnalysis> {
  return analysisOf(await hostJson('/api/workflow-analyses', { method: 'POST', body: { ...place, ...input } }));
}

export async function readAnalysis(place: AnalysisPlace, id: string, signal?: AbortSignal): Promise<LaneAnalysis> {
  return analysisOf(await hostJson(`/api/workflow-analyses/${encodeURIComponent(id)}?${placeQuery(place)}`, { signal }));
}

export async function listAnalyses(place: AnalysisPlace, lane: string, signal?: AbortSignal): Promise<AnalysisRow[]> {
  return (await hostJson(`/api/workflow-analyses?${placeQuery(place, { project: place.project, lane })}`, { signal })).analyses as AnalysisRow[];
}

const copyRules = '动手前先运行 pf help workflow-format 看格式；改完在副本目录里运行 pf workflow validate . 和 pf workflow trial . 自检，没通过就接着改，直到适用的路都通过；除了这三条，不要执行别的命令、跑测试或修改已保存的工作流；保存由用户确认。';

export function trialPrompt(trial: LaneTrial): string {
  const { missing, paths, problems } = trial;
  const words = laneTrialWords(trial);
  if (missing) {
    const names = Object.entries(words.paths).map(([key, label]) => `${label}（${key}）`).join('、');
    return `请给当前编辑副本写试跑数据 ${LANE_TRIAL_FILE}，和 LANE.md 放在一起。四条路都要写：${names}；不适用的那条写一句原因。${copyRules}`;
  }
  const lines = paths.filter(item => item.status === 'fail').map(item => [
    `${words.paths[item.path]}：${item.at ? `停在 ${item.at}` : '没通过'}`,
    ...item.engine.map(line => `- ${words.engine}：${line}`),
    ...item.extra.map(line => `- 试跑另查的：${line}`),
  ].join('\n'));
  if (problems.length) lines.push(`不属于哪一条路：\n${problems.map(line => `- 试跑另查的：${line}`).join('\n')}`);
  return `请按下面的试跑结果改当前编辑副本。先看清是工作流没写对，还是 ${LANE_TRIAL_FILE} 写得和工作流不一样，再改该改的那一边，不要只把数据改成正好能过。${copyRules}\n\n${lines.join('\n\n')}`;
}

export function improvementPrompt(suggestions: readonly Suggestion[]): string {
  const lines = suggestions.map((s, i) => [
    `${i + 1}. 问题：${s.problem}`,
    `   证据：${s.evidence.tickets.join('、') || '（见统计）'}，共 ${s.evidence.count} 次（发现 ${s.finding}）`,
    `   建议改动：${s.change}`,
    ...s.expected ? [`   预期：${s.expected}（指标 ${s.metric}）`] : [`   预期改善：${s.metric}`],
  ].join('\n'));
  return `请基于当前编辑副本处理下面 ${suggestions.length} 条改进意见：逐条说明改动，把修改应用到当前副本即可；${copyRules}\n\n${lines.join('\n\n')}`;
}
