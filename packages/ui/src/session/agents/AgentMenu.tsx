import { useState } from 'react';
import type { Agent, Session, Workspace } from '@polyforge/contract';
import type { AgentsIcon } from './agents.ts';
import { MenuPopup, MenuRow } from './MenuPopup.tsx';
import { projectsIn } from '../model/session-groups.ts';
import { AgentPlaces, onDutyAt, onDutyNow, onlyProject, startOf, type AgentStart } from './ProjectRows.tsx';

export const agentKinds = (agents: readonly Agent[]) => [
  { label: '来自 AIHub', rows: agents.filter(agent => !agent.builtin && Boolean(agent.origin)) },
  { label: '内置', rows: agents.filter(agent => agent.builtin) },
  { label: '自己定义的', rows: agents.filter(agent => !agent.builtin && !agent.origin) },
].filter(kind => kind.rows.length > 0);

export function AgentMenu({ anchor, icon, agents, sessions, workspaces, bare, onPick, onManage, onClose }: {
  anchor: HTMLElement; icon: AgentsIcon; agents: Agent[]; sessions: readonly Session[]; workspaces: Workspace[]; bare: boolean;
  onPick: (start?: AgentStart) => void; onManage: () => void; onClose: () => void;
}) {
  const [picking, setPicking] = useState<string>();
  const [first] = workspaces, several = workspaces.flatMap(projectsIn).length > 1;
  const choose = (run: () => void) => () => {
    onClose();
    run();
  };
  return <MenuPopup anchor={anchor} label="新建会话" onClose={onClose}>
    <MenuRow icon={icon} name="session" title="普通会话" note="直接聊，不带固定要求" run={choose(() => onPick())} />
    <hr />
    {agentKinds(agents.filter(({ fixed }) => !fixed)).map(({ label, rows }) => <div key={label} role="group" aria-label={label}>
      <h3 aria-hidden="true">{label}</h3>
      {rows.map(agent => {
        const { id, name, note } = agent, direct = !first || (bare && (agent.onDuty || !several)), open = direct ? undefined : picking === id;
        return <div key={id}>
          <MenuRow icon={icon} name="agent" title={name} note={direct && onDutyAt(agent, sessions, first?.path) ? onDutyNow : note} expanded={open}
            run={direct ? choose(() => onPick(startOf(agent, first?.path, onlyProject(first)))) : () => setPicking(open ? undefined : id)} />
          {open && <div className="agent-menu-projects"><AgentPlaces icon={icon} agent={agent} sessions={sessions} workspaces={workspaces} bare={bare}
            onPick={start => choose(() => onPick(start))()} /></div>}
        </div>;
      })}
    </div>)}
    {agents.length > 0 && <hr />}
    <MenuRow icon={icon} name="settings" title="管理智能体…" run={choose(onManage)} />
  </MenuPopup>;
}
