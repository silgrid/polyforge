import { missingWorkflowReason, workedBySession, workflowLabel, type WorkRow } from '@polyforge/contract';

export const plainType = '普通';
export const types = [plainType, 'Epic', '登记'];

export function workType(row: WorkRow): string {
  if (row.childCount) return 'Epic';
  if (!row.bundle) return '登记';
  if (workedBySession(row.bundle)) return workflowLabel(row.bundle)!;
  return plainType;
}

export function itemChatDraft(item: WorkRow, childCount?: number): string {
  const ref = item.slug ?? item.id;
  if (item.displayReason === missingWorkflowReason && item.bundle) {
    const head = `工单 ${ref}（AIHub ${item.profile}）绑定的工作流 ${item.bundle} 已经去掉`;
    if (item.childCount ?? childCount) {
      return `${head}；子票还没开工就改绑，已经开工的改不了，子票做完后取消它（pf cancel ${ref}）。`;
    }
    return `${head}，请帮我换一个工作流（pf file edit ${ref} --bundle <工作流>）。`;
  }
  const head = `请按 ticket-talk 技能和我聊工单 ${ref}（AIHub ${item.profile}）：${item.goal}`;
  return `${head}\n先读正文、评论和方案审查，再和我把它聊清楚。\n\n我想说的：`;
}
