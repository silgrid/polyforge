import { useState } from 'react';
import type { Agent, AgentTimers, Session, Workspace } from '@polyforge/contract';
import { agentTypeRank, libraryGroups, libraryTags } from '@polyforge/ui/kit/browser';
import { LibraryTags } from '@polyforge/ui/kit/components';
import { agentHasTimers, agentTypeTags } from './agents.ts';
import type { AgentsIcon } from './agents.ts';
import { MenuPopup, MenuRow } from './MenuPopup.tsx';
import { projectsIn } from '../model/session-groups.ts';
import { AgentPlaces, onDutyAt, onDutyNow, onlyProject, startOf, type AgentStart } from './ProjectRows.tsx';

type AgentMenuProps = {
  anchor: HTMLElement;
  icon: AgentsIcon;
  agents: Agent[];
  timers?: Record<string, AgentTimers>;
  sessions: readonly Session[];
  workspaces: Workspace[];
  bare: boolean;
  onPick: (start?: AgentStart) => void;
  onManage: () => void;
  onClose: () => void;
};

export function AgentMenu({ anchor, icon, agents, timers, sessions, workspaces, bare, onPick, onManage, onClose }: AgentMenuProps) {
  const [picking, setPicking] = useState<string>();
  const [first] = workspaces;
  const several = workspaces.flatMap(projectsIn).length > 1;
  const choose = (run: () => void) => () => {
    onClose();
    run();
  };
  const groups = libraryGroups(agents.filter(({ fixed }) => !fixed), {
    name: agent => agent.name,
    builtin: agent => agent.builtin,
    origin: agent => agent.origin,
    typeRank: agent => agentTypeRank(agent, agentHasTimers(timers, agent.id)),
  });
  return <MenuPopup anchor={anchor} label="新建会话" onClose={onClose}>
    <MenuRow icon={icon} name="session" title="普通会话" note="直接聊，不带固定要求" run={choose(() => onPick())} />
    <hr />
    {groups.map(({ label, rows }) => <div key={label} role="group" aria-label={label}>
      <h3 aria-hidden="true">{label}</h3>
      {rows.map(agent => {
        const { id, name, note } = agent;
        const direct = !first || (bare && (agent.onDuty || !several));
        const open = direct ? undefined : picking === id;
        const tags = libraryTags({
          builtin: agent.builtin,
          origin: agent.origin,
          typeTags: agentTypeTags(agent, agentHasTimers(timers, id)),
          modified: Boolean((agent.builtin || agent.origin) && agent.version),
          officialNews: Boolean(agent.news),
        });
        const runRow = direct
          ? choose(() => onPick(startOf(agent, first?.path, onlyProject(first))))
          : () => setPicking(open ? undefined : id);
        return <div key={id}>
          <MenuRow icon={icon} name="agent" title={name} tags={tags.length > 0 ? <LibraryTags tags={tags} /> : undefined}
            note={direct && onDutyAt(agent, sessions, first?.path) ? onDutyNow : note} expanded={open} run={runRow} />
          {open && <div className="agent-menu-projects">
            <AgentPlaces icon={icon} agent={agent} sessions={sessions} workspaces={workspaces} bare={bare}
              onPick={start => choose(() => onPick(start))()} />
          </div>}
        </div>;
      })}
    </div>)}
    {agents.length > 0 && <hr />}
    <MenuRow icon={icon} name="settings" title="管理智能体…" run={choose(onManage)} />
  </MenuPopup>;
}
