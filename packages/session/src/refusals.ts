import { isEventSendId, readLetter } from '@polyforge/contract';
import { liaisonAgent } from './liaison-agent.ts';
import type { Session } from './store.ts';

export function eventTurn(turn?: { sendId?: string }, session?: { doing?: string }): boolean {
  return isEventSendId(turn?.sendId) || (session?.doing !== undefined && readLetter(session.doing)?.source === 'event');
}

export function switchRefusal({ kind, dispatch, startedBy, tryout }: Session): string | undefined {
  if (tryout) return '试用会话请换完 Harness 后重新试用。';
  if (kind === 'butler' || dispatch) return '它用哪个 Harness 写在工作流里，这里不能换。';
  if (startedBy) return '这个会话是派出来的，不能换 Harness。';
  return undefined;
}

export function permissionsLocked({ kind, agent }: Session): string | undefined {
  if (kind === 'workflow') return '工作流编辑会话只能改自己的副本，权限不能换。';
  if (kind === 'butler') return '它的权限写在工作流里，这里只能看。';
  if (agent?.id === liaisonAgent) return '联络员只能看，权限不能改。';
  return undefined;
}

export function workflowRefusal({ kind, startedBy, turnWord }: Session): string | undefined {
  if (kind === 'workflow') return '工作流编辑会话不能开工作流，也不能认领工单。';
  if (startedBy) return '你是别的会话派出来的，不能再开工作流。自己做，或者在回答里写明要开什么。';
  if (turnWord === 'event') return '这条监听没有打开「允许直接派发」，不能开工作流，也不能提交或认领工单。';
  return undefined;
}

export function startRefusal({ kind, agent, startedBy, tryout }: Session): string | undefined {
  if (tryout) return '试用会话不能派别的智能体。';
  if (kind === 'butler') return '这里的活由工作流派，不能另派智能体。';
  if (startedBy) return '这个会话是别的会话派出来的，不能再派别人。自己做，或者在回答里写明要派什么。';
  if (agent?.id === liaisonAgent) return '联络员不开新会话。留给用户，告诉他要做什么。';
  return undefined;
}

export function eventSendRefusal({ kind, butler, dispatch, agent, startedBy, turnWord }: Session): string | undefined {
  if (kind === 'butler' || butler) return '这个会话由工作流管理，不能发事件。';
  if (dispatch === 'step') return '步骤会话不能发事件。';
  if (startedBy) return '这个会话是别的会话派出来的，不能发事件。';
  if (agent?.id === liaisonAgent) return '联络员不能发事件。';
  if (turnWord === 'event') return '这条监听没有打开「允许直接派发」，不能发事件。';
  return undefined;
}
