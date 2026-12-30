import type { AgentRoundState } from '@polyforge/contract';

export { partyName } from '@polyforge/contract';

export const roundStates: Record<AgentRoundState, string> = {
  pending: '待处理', waiting: '还没回', working: '处理中', answered: '已回', stopped: '停下了，没回信', undelivered: '没送到', done: '办完了',
  drafted: '写好了，没发', unwritten: '没写出来', sent: '已发送',
};
