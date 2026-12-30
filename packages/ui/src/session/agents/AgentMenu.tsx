import { useState } from 'react';
import type { Agent, Workspace } from '@polyforge/contract';
import type { AgentsIcon } from './agents.ts';
import { MenuPopup, MenuRow } from './MenuPopup.tsx';
import { projectsIn } from '../model/session-groups.ts';
import { AgentPlaces, startOf, type AgentStart } from './ProjectRows.tsx';

export const agentKinds = (agents: readonly Agent[]) => [
  { label: '内置', rows: agents.filter(agent => agent.builtin) },
  { label: '自己定义的', rows: agents.filter(agent => !agent.builtin) },
].filter(kind => kind.rows.length > 0);

export function AgentMenu({ anchor, icon, agents, workspaces, bare, onPick, onManage, onClose }: {
  anchor: HTMLElement; icon: AgentsIcon; agents: Agent[]; workspaces: Workspace[]; bare: boolean;
  onPick: (start?: AgentStart) => void; onManage: () => void; onClose: () => void;
}) {
  const [picking, setPicking] = useState<string>();
  const projects = workspaces.flatMap(projectsIn), direct = !workspaces.length || (bare && projects.length < 2);
  const choose = (run: () => void) => () => {
    onClose();
    run();
  };
  return <MenuPopup anchor={anchor} label="新建会话" onClose={onClose}>
    <MenuRow icon={icon} name="session" title="普通会话" note="直接聊，不带固定要求" run={choose(() => onPick())} />
    <hr />
    {agentKinds(agents).map(({ label, rows }) => <div key={label} role="group" aria-label={label}>
      <h3 aria-hidden="true">{label}</h3>
      {rows.map(agent => {
        const { id, name, note } = agent, open = direct ? undefined : picking === id;
        return <div key={id}>
          <MenuRow icon={icon} name="agent" title={name} note={note} expanded={open}
            run={direct ? choose(() => onPick(startOf(agent, workspaces[0]?.path, projects[0]?.key))) : () => setPicking(open ? undefined : id)} />
          {open && <div className="agent-menu-projects"><AgentPlaces icon={icon} agent={agent} workspaces={workspaces} bare={bare}
            onPick={start => choose(() => onPick(start))()} /></div>}
        </div>;
      })}
    </div>)}
    {agents.length > 0 && <hr />}
    <MenuRow icon={icon} name="settings" title="管理智能体…" run={choose(onManage)} />
  </MenuPopup>;
}
