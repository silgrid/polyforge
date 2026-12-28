// The statuses of conformance/tables/wi-status.json, which test/wi-status.test.ts holds equal, with the pages' labels.

/** In display order: the unfinished ones first. */
export const workItemStatuses = [
  { value: 'draft', label: '草稿' },
  { value: 'needs_owner', label: '等你确认' },
  { value: 'ready', label: '就绪' },
  { value: 'running', label: '运行中' },
  { value: 'paused', label: '已暂停' },
  { value: 'parked', label: '搁置' },
  { value: 'wrapping', label: '收尾中' },
  { value: 'done', label: '已完成' },
  { value: 'canceled', label: '已取消' },
  { value: 'failed', label: '失败' },
] as const;

/** The work item runs no more. */
export const terminalWorkItemStatuses: readonly string[] = ['done', 'canceled', 'failed'];
