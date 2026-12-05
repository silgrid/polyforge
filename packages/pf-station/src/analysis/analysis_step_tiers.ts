// analysis_step_tiers.ts — the pre-submit analysis's capability-tier material (polyforge#286 dev.29 E7; Go:
// internal/polyforge/daemon/analysis_step_tiers.go, polyforge#81 u4 AC4). The station attaches the Host [step_tiers]
// catalog (each tier's ordered candidates) and the ticket's own lane step table to the analysis prompt, so the
// analysis can recommend one catalog tier per step. A prompt section only: nothing here writes an override or an attrs
// key. An empty catalog is one fallback line; a lane this machine cannot read is named as such — no tier or step is
// invented.

import * as gostd from '@polyforge/pf-core/gostd';
import type { api } from '@polyforge/pf-core/contract';
import type { AnalysisFace } from './face.ts';

/** Go analysisStepTiersSection: the catalog and the lane step table, or the fallback lines. Never fails. */
export function analysisStepTiersSection(face: AnalysisFace, item: api.WorkItem): string {
  let b = '步骤能力档目录与车道 step 表：\n\n';
  const catalog = face.ports.stepTiersCatalog() ?? {};
  const tiers = gostd.sortedGo(Object.keys(catalog));
  if (tiers.length === 0) {
    b += 'Host 未配置 [step_tiers]（目录为空）——无法按档推荐；请在「步骤能力档建议」里为每个 step 写「不设」并说明原因，不要编造档名。\n';
  } else {
    b += 'Host [step_tiers] 目录（每个档一组按优先级排列的 `<harness>:<model>[:<effort>]` 候选）：\n\n';
    for (const tier of tiers) b += `- ${tier}: ${(catalog[tier] ?? []).join(', ')}\n`;
    b +=
      '\nstep 平时的取模型顺序里也有这个目录：标了 model_tier 的 step 在工作空间 yaml 没给它配模型时用同名档，其余 step 在 yaml 没配、车道 step 也没自带候选时用 `default` 档。`default` 是约定的主力档；在本票的单票覆盖里选它等于「不设」（沿用该 step 平时的解析链）。\n';
  }
  const bundle = item.bundle_name ?? '';
  if (bundle === '') {
    return b + '\n本票没有声明车道（bundle）——无法列出 step 表；请在「步骤能力档建议」里写明无法推荐档名。\n';
  }
  const lane = face.ports.laneOf(item.project, bundle, item.lane_pin ?? null);
  if (lane === null || lane.steps.length === 0) {
    return b + `\n本车道 ${bundle} 在本机不可读——无法列出 step 表，请在「步骤能力档建议」里写明无法推荐档名（不要编造 step 或档名）。\n`;
  }
  b += `\n本车道 ${bundle}（项目 ${item.project}）的 step 表：\n\n| step | model_tier | model_candidates |\n|---|---|---|\n`;
  for (const s of lane.steps) b += `| ${s.id} | ${s.modelTier} | ${(s.modelCandidates ?? []).join(', ')} |\n`;
  return b + '\n按每个 step 的判断/机械程度在「步骤能力档建议」里给出建议档名与理由；档名只取上面目录里的名字。\n';
}
