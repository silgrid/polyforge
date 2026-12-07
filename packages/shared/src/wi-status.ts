// The work-item main statuses as the page and the host service show them: the value, its label, and the unfinished
// ones first — conformance/tables/wi-status.json's statuses (test/wi-status.test.ts holds the two equal).

/** Every status in display order, with its label. */
export const workItemStatuses = [
  { value: 'draft', label: '草稿' },
  { value: 'needs_owner', label: '待人回答' },
  { value: 'ready', label: '就绪' },
  { value: 'running', label: '运行中' },
  { value: 'paused', label: '已暂停' },
  { value: 'parked', label: '搁置' },
  { value: 'wrapping', label: '收尾中' },
  { value: 'done', label: '已完成' },
  { value: 'canceled', label: '已取消' },
  { value: 'failed', label: '失败' },
] as const;
export type WorkItemStatus = (typeof workItemStatuses)[number]['value'];

/** The terminal statuses: the work item runs no more. */
export const terminalWorkItemStatuses: readonly string[] = ['done', 'canceled', 'failed'];
/** The unfinished statuses, in display order. */
export const unfinishedWorkItemStatuses: readonly string[] = workItemStatuses.map(s => s.value).filter(s => !terminalWorkItemStatuses.includes(s));

/** The label of a status (the value itself when it is no status). */
export function workItemStatusLabel(status: string): string {
  return workItemStatuses.find(s => s.value === status)?.label ?? status;
}
