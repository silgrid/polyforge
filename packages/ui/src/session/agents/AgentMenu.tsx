import type { Agent } from '@polyforge/contract';
import type { AgentsIcon } from './agents.ts';
import { MenuPopup, MenuRow } from './MenuPopup.tsx';

export const agentKinds = (agents: readonly Agent[]) => [
  { label: '内置', rows: agents.filter(agent => agent.builtin) },
  { label: '自己定义的', rows: agents.filter(agent => !agent.builtin) },
].filter(kind => kind.rows.length > 0);

export function AgentMenu({ anchor, icon, agents, onPick, onManage, onClose }: {
  anchor: HTMLElement; icon: AgentsIcon; agents: Agent[]; onPick: (agent?: string) => void; onManage: () => void; onClose: () => void;
}) {
  const choose = (run: () => void) => () => {
    onClose();
    run();
  };
  return <MenuPopup anchor={anchor} label="新建会话" onClose={onClose}>
    <MenuRow icon={icon} name="session" title="普通会话" note="直接聊，不带固定要求" run={choose(() => onPick())} />
    <hr />
    {agentKinds(agents).map(({ label, rows }) => <div key={label} role="group" aria-label={label}>
      <h3 aria-hidden="true">{label}</h3>
      {rows.map(agent => <MenuRow key={agent.id} icon={icon} name="agent" title={agent.name} note={agent.note} run={choose(() => onPick(agent.id))} />)}
    </div>)}
    {agents.length > 0 && <hr />}
    <MenuRow icon={icon} name="settings" title="管理智能体…" run={choose(onManage)} />
  </MenuPopup>;
}
