export const butlerName = (workItem: string) => `#${workItem.slice(workItem.lastIndexOf('#') + 1)} 的启动智能体`;

export const agentName = ({ name = '', work_item }: { name?: string; work_item?: string }) =>
  work_item ? butlerName(work_item) : name.replace(/\s+/g, ' ').trim() || '未命名会话';

export const agentPlace = (
  { user_id, user_name, machine_name }: { user_id: string; user_name: string; machine_name: string }, me: string | undefined) =>
  user_id === me ? `我的 ${machine_name}` : `${user_name} · ${machine_name}`;
