import { useState, type ReactNode } from 'react';
import { missingWorkflowReason } from '@polyforge/contract';
import type { OpenTicketChat, TicketChatTarget } from '@polyforge/ui/execution';
import { Button, useSessionOpening } from '@polyforge/ui/kit/components';
import { projectWorkspaces } from '@polyforge/ui/session/model';
import { SessionChooser, unreadWorkspaces, useChosenSession, type Desktop } from './session-chooser.tsx';

function openingWords({ slug, reason }: TicketChatTarget): string {
  if (reason === missingWorkflowReason) {
    const head = `工单 ${slug} 绑定的工作流已经去掉，请帮我换一个工作流（pf file edit ${slug} --bundle <工作流>）`;
    return `${head}；如果是子票已开工的父票改不了，等子票做完后取消它（pf cancel ${slug}）。`;
  }
  return `用聊票技能和我聊 ${slug}：先用三句话说清这张工单要做什么，再一起把没定的地方定下来。`;
}

export function useTicketChat(state: Desktop): { open: OpenTicketChat | undefined; dialog: ReactNode } {
  const [asked, setAsked] = useState<{ key: string; ticket: TicketChatTarget }>();
  const key = state.connection?.key;
  return {
    open: key ? ticket => setAsked({ key, ticket }) : undefined,
    dialog: asked && asked.key === key ? <TicketChat state={state} ticket={asked.ticket} onClose={() => setAsked(undefined)} /> : undefined,
  };
}

function TicketChat({ state, ticket, onClose }: { state: Desktop; ticket: TicketChatTarget; onClose: () => void }) {
  const words = openingWords(ticket);
  const chosen = useChosenSession(state, onClose);
  const own = projectWorkspaces(state.registered, ticket);
  const paths = new Set(own.map(row => row.path));
  const rows = state.pickable.filter(row => paths.has(state.placed(row).workspace ?? ''));
  const empty = unreadWorkspaces(state) ?? (own.length ? `项目 ${ticket.project} 的工作空间里还没有会话，可以新建一个。`
    : `项目 ${ticket.project} 还没有绑定到这台主机在用的工作空间，所以没有它的会话。`);
  const opening = useSessionOpening(chosen.create, '开聊', words);
  const start = () => {
    if (paths.has(ticket.workspace)) chosen.create(ticket.workspace, words);
    else void opening.start(ticket.profile, ticket.project);
  };
  return <SessionChooser state={state} title="选择会话开聊" rows={rows} empty={empty} onClose={onClose} onOpen={row => chosen.open(row, words)}
    create={<Button kind="primary" disabled={!chosen.canCreate || opening.reading} onClick={start}>{opening.reading ? '正在查找工作空间…' : '新建会话'}</Button>}
    before={<p className="muted">要聊的工单：{ticket.slug}。{own[0] && `只列工作空间「${own[0].name}」的会话；`}新会话用主机默认模型。</p>} after={opening.notes} />;
}
