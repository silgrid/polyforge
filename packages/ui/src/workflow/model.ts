import type { LaneEntry, LaneStep } from '@polyforge/contract';
import type { WorkflowModels } from './types.ts';
export const RUNS: readonly LaneStep['run'][] = ['session', 'tool:sync', 'tool:publish', 'tool:merge'];
/** A lane installed from the factory is built-in and read-only; a workspace copy or a flagged built-in is not. */
export const isBuiltin = (entry: Pick<LaneEntry, 'builtin' | 'readonly' | 'source'>) =>
  entry.builtin === true || entry.readonly === true || (entry.builtin === undefined && entry.source === 'factory');
export const runText: Record<LaneStep['run'], string> = { session: '会话', 'tool:sync': '工具 · 同步', 'tool:publish': '工具 · 发布', 'tool:merge': '工具 · 合入' };
export const stepUsesSession = (step: LaneStep) => step.run === 'session' || (step.run === 'tool:sync' && !!step.brief);
export type StepModel = { kind: 'tool' } | { kind: 'unset' } | { kind: 'unknown'; text: string } | { kind: 'models'; source: string; models: readonly string[] };
export function stepModel(step: LaneStep, models?: WorkflowModels): StepModel {
  if (!stepUsesSession(step)) return { kind: 'tool' };
  if (!models) return { kind: 'unknown', text: '模型链未知（未提供模型配置）' };
  if (models.error) return { kind: 'unknown', text: `未知（${models.error}）` };
  const own = models.steps?.[step.id];
  if (own?.length) return { kind: 'models', source: '步骤设置', models: own };
  if (models.project?.length) return { kind: 'models', source: '项目默认', models: models.project };
  if (models.host.length) return { kind: 'models', source: '主机默认', models: models.host };
  return { kind: 'unset' };
}
export function modelLine(step: LaneStep, models?: WorkflowModels) {
  const found = stepModel(step, models);
  if (found.kind === 'tool') return '工具步骤不调用模型';
  if (found.kind === 'unset') return '未配置模型';
  if (found.kind === 'unknown') return found.text;
  return `模型链：${found.models.join(' → ')}（${found.source}）`;
}
