// 「开聊」 of a ticket's card: the project's sessions to talk in, or a new one, its opening words waiting in the message box.
import { useState, type ReactNode } from 'react';
import { harnessLabel } from '@polyforge/contract';
import type { OpenTicketChat, TicketChatTarget } from '@polyforge/ui/execution';
import { Button, Dialog, useSessionOpening } from '@polyforge/ui/kit/components';
import { firstUsable } from '@polyforge/ui/kit/state';
import { projectWorkspaces } from '@polyforge/ui/session/model';
import { SessionPicker } from '@polyforge/ui/session/pane';
import type { useDesktop } from './useDesktop.tsx';
import { Icon } from './pages/ShellIcon.tsx';

type Desktop = ReturnType<typeof useDesktop>;

const openingWords = (slug: string) => `用聊票技能和我聊 ${slug}：先用三句话说清这张票要做什么，再一起把没定的地方定下来。`;

/** The shell's side of the panel's `onChat`; `dialog` is what it shows meanwhile. */
export function useTicketChat(state: Desktop): { open: OpenTicketChat | undefined; dialog: ReactNode } {
  const [asked, setAsked] = useState<{ key: string; ticket: TicketChatTarget }>();
  const key = state.connection?.key;
  return {
    open: key ? ticket => setAsked({ key, ticket }) : undefined,
    dialog: asked && asked.key === key ? <TicketChat state={state} ticket={asked.ticket} onClose={() => setAsked(undefined)} /> : undefined,
  };
}

function TicketChat({ state, ticket, onClose }: { state: Desktop; ticket: TicketChatTarget; onClose: () => void }) {
  const { registered, workspaceIndex, workspaceState, workstationSettings: settings, harnessOptions, panes, layout } = state;
  const words = openingWords(ticket.slug);
  const own = projectWorkspaces(registered, ticket);
  const paths = new Set(own.map(row => row.path));
  const rows = state.pickable.filter(row => paths.has(state.placed(row).workspace ?? ''));
  const unread = workspaceIndex?.unavailable ?? (workspaceIndex ? undefined : workspaceState?.error);
  const empty = unread ? `读不到这台主机的工作空间，列不出会话：${unread}` : !workspaceIndex ? '正在读取工作空间…'
    : own.length ? `项目 ${ticket.project} 的工作空间里还没有会话，可以新建一个。`
      : `项目 ${ticket.project} 还没有绑定到这台主机在用的工作空间，所以没有它的会话。`;
  /** A phone's panel covers the conversation. */
  const leave = () => {
    onClose();
    if (state.viewport <= 1000) state.setPanel('closed', 'conversation');
  };
  const create = (path: string) => {
    leave();
    const chain = settings.tiers?.find(tier => tier.id === 'default')?.candidates ?? [];
    void state.newSession(layout.selected, path, words,
      firstUsable(chain, id => Boolean(harnessOptions.find(option => option.id === id)?.blocked), settings.harnessCatalogs));
  };
  const opening = useSessionOpening(create, '开聊', words);
  const start = () => {
    if (paths.has(ticket.workspace)) create(ticket.workspace);
    else void opening.start(ticket.profile, ticket.project);
  };
  return <Dialog title="选择会话开聊" className="ticket-chat" onClose={onClose} footer={<Button kind="primary"
    disabled={!state.canCreate || opening.reading || (settings.settingsLoading && !settings.tiers)} onClick={start}>
    {opening.reading ? '正在查找工作空间…' : '新建会话'}</Button>}>
    <p className="muted">要聊的工单：{ticket.slug}。只列项目 {ticket.project} 的会话；新会话用主机默认模型。</p>
    <SessionPicker rows={rows} empty={empty} removedWorkspaceTitle={state.removedWorkspaceTitle} icon={Icon}
      describe={row => `${state.groupLabel(state.placed(row))} · ${harnessLabel(row.harness)}`}
      status={row => {
        const at = panes.findIndex(pane => pane.tabs.some(tab => tab.id === row.id));
        return at >= 0 ? `已在窗格 ${at + 1} 打开` : undefined;
      }}
      onOpen={row => { leave(); void state.openSession(row, layout.selected, words); }} />
    {opening.notes}
  </Dialog>;
}
