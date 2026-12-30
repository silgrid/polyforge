export type SessionBusy = 'awaiting-input' | 'turn-running' | 'session-busy' | 'background-work';

const why: Record<SessionBusy, (action: string) => string> = {
  'awaiting-input': action => `会话在等你答复：答复后再${action}。`,
  'turn-running': action => `这一轮还在运行：等它结束或先停止，再${action}。`,
  'session-busy': action => `会话正在处理另一条命令，请稍后再${action}。`,
  'background-work': action => `后台任务还在运行，${action}会结束它们：等它们结束或先停止，再${action.replace('从此处', '')}。`,
};

/** Why a session cannot do it now, in the words of the host and of the page alike. */
export const sessionBusyText = (reason: SessionBusy, action: string): string => why[reason](action);
export const childUnfinishedText = (name: string, action = '交接'): string => `派出去的「${name}」还没做完，等它交回结论再${action}。`;
