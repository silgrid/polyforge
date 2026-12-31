export const workItemStatuses = [
  { value: 'draft', label: '草稿' },
  { value: 'needs_owner', label: '等你确认' },
  { value: 'ready', label: '就绪' },
  { value: 'running', label: '运行中' },
  { value: 'paused', label: '已暂停' },
  { value: 'parked', label: '出错搁置' },
  { value: 'wrapping', label: '收尾中' },
  { value: 'done', label: '已完成', terminal: true },
  { value: 'canceled', label: '已取消', terminal: true },
  { value: 'failed', label: '失败', terminal: true },
] as const;

export const terminalWorkItemStatuses: readonly string[] = workItemStatuses.filter(s => 'terminal' in s).map(s => s.value);
