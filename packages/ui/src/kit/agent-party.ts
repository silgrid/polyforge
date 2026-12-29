import type { AgentParty, AgentRoundState } from '@polyforge/contract';

export const roundStates: Record<AgentRoundState, string> = {
  pending: '待处理', waiting: '还没回', working: '处理中', answered: '已回', stopped: '停下了，没回信', undelivered: '没送到', done: '办完了',
  drafted: '写好了，没发', unwritten: '没写出来', sent: '已发送',
};

export function partyName({ mine, person = '', chat, agent, name, workItem, host }: AgentParty, letter = false): string {
  if (chat !== undefined) return `和${chat}的聊天`;
  const whose = mine ? '' : `${person}的`;
  if (!agent) return mine ? '你' : person;
  if (agent === 'butler') return `${whose}${mine || !workItem ? '' : ' '}${workItem ? `#${workItem.slice(workItem.lastIndexOf('#') + 1)} 的` : ''}票管家`;
  if (!mine) return name ? `${whose}${letter ? '会话' : ''}「${name}」` : `${whose}会话`;
  return `${name ?? '未命名会话'}${host ? `（${host}）` : ''}`;
}
