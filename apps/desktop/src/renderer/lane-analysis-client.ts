import { record } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';

// The host's /api/workflow-analyses (apps/station/src/faces/lane-analysis.ts): the station's analysis record of one lane, as the page
// reads it. Every count is the station's; the page only shows them.

export type Usage = { input: number; cache_read: number; cache_write: number; output: number };
export type Counted = { count: number; tickets: string[] } & Record<string, unknown>;
/** One statistics block (execution laneanalysis LaneStatsBlock), the fields the page shows. */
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
/** Where an analysis runs: the workspace, its AIHub (Cell profile) and the project the station's task runs for. */
export type AnalysisPlace = { workspace: string; profile: string; project: string };

const states = new Set(['running', 'done', 'failed']);
const verdicts = new Set(['insufficient', 'none', 'ask']);
const garbled = () => new Error('主机返回了无法识别的分析数据。');

function analysisOf(value: unknown): LaneAnalysis {
  const row = record(value);
  const stats = record(row.stats);
  if (typeof row.id !== 'string' || !states.has(row.state as string) || !verdicts.has(row.verdict as string) || !record(stats.overall).final) throw garbled();
  return { ...row, findings: Array.isArray(row.findings) ? row.findings : [], suggestions: Array.isArray(row.suggestions) ? row.suggestions : [],
    error: typeof row.error === 'string' ? row.error : '' } as LaneAnalysis;
}

const placeQuery = (place: Pick<AnalysisPlace, 'workspace' | 'profile'>, extra: Record<string, string> = {}) =>
  new URLSearchParams({ workspace: place.workspace, profile: place.profile, ...extra }).toString();

export async function startAnalysis(place: AnalysisPlace, input: { lane: string; version?: string; allProjects?: boolean; since?: string }):
  Promise<LaneAnalysis> {
  return analysisOf(await hostJson('/api/workflow-analyses', { method: 'POST', body: { ...place, ...input } }));
}

export async function readAnalysis(place: AnalysisPlace, id: string, signal?: AbortSignal): Promise<LaneAnalysis> {
  return analysisOf(await hostJson(`/api/workflow-analyses/${encodeURIComponent(id)}?${placeQuery(place)}`, { signal }));
}

export async function listAnalyses(place: AnalysisPlace, lane: string, signal?: AbortSignal): Promise<AnalysisRow[]> {
  const row = record(await hostJson(`/api/workflow-analyses?${placeQuery(place, { project: place.project, lane })}`, { signal }));
  if (!Array.isArray(row.analyses)) throw garbled();
  return row.analyses.map(record).filter(item => typeof item.id === 'string') as AnalysisRow[];
}

/** The message prefilled into the workflow edit session: the chosen suggestions and their counted evidence, never sent on its own. */
export function improvementPrompt(suggestions: readonly Suggestion[]): string {
  const lines = suggestions.map((s, i) => [
    `${i + 1}. 问题：${s.problem}`,
    `   证据：${s.evidence.tickets.join('、') || '（见统计）'}，共 ${s.evidence.count} 次（发现 ${s.finding}）`,
    `   建议改动：${s.change}`,
    ...s.expected ? [`   预期：${s.expected}（指标 ${s.metric}）`] : [`   预期改善：${s.metric}`],
  ].join('\n'));
  return `请基于当前编辑副本处理下面 ${suggestions.length} 条改进意见：逐条说明改动，把修改应用到当前副本即可；不要执行命令、跑测试或修改已安装的工作流；保存前请用 pf workflows validate 自检，保存由用户确认。\n\n${lines.join('\n\n')}`;
}
