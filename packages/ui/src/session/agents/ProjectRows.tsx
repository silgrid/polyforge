import type { Agent, Workspace } from '@polyforge/contract';
import type { AgentsIcon } from './agents.ts';
import { MenuRow } from './MenuPopup.tsx';

export type AgentStart = { agent: string; cwd?: string; project?: string; opening?: string };

export const projectsIn = ({ bindings }: Workspace) =>
  bindings.flatMap(({ profile, projects }) => projects.map(name => ({ key: `${profile}/${name}`, name })));
export const projectName = (key: string) => key.slice(key.indexOf('/') + 1);
export const placeOf = (workspaces: Workspace[], key: string) =>
  workspaces.find(item => projectsIn(item).some(row => row.key === key))?.name ?? '没绑工作空间';
export const startOf = ({ id, opening, openings }: Agent, cwd?: string, project?: string): AgentStart =>
  ({ agent: id, cwd, project, opening: (project && openings?.[project]) ?? opening });

export function ProjectRows({ icon, workspaces, bare, row }: {
  icon?: AgentsIcon; workspaces: Workspace[]; bare?: boolean; row: (cwd: string, project?: string) => { note?: string; run?: () => void };
}) {
  return workspaces.map(workspace => {
    const { path, name } = workspace, projects = projectsIn(workspace);
    return <div key={path} role="group" aria-label={name}>
      {!bare && <h3 aria-hidden="true">{name}</h3>}
      {projects.map(({ key, name }) => <MenuRow key={key} icon={icon} name="folder" title={name} {...row(path, key)} />)}
      {!projects.length && <MenuRow icon={icon} name="folder" title="就在这个工作空间" {...row(path)} />}
    </div>;
  });
}

export function AgentPlaces({ icon, agent, workspaces, bare, onPick }: {
  icon: AgentsIcon; agent: Agent; workspaces: Workspace[]; bare?: boolean; onPick: (start: AgentStart) => void;
}) {
  const row = (cwd?: string, project?: string) => {
    const where = project ? '' : cwd ? '没绑项目 · ' : '在主机根目录打开 · ';
    return { note: (project && agent.openings?.[project]) ?? `${where}${agent.opening ? '用默认的开场消息' : '等你先说'}`,
      run: () => onPick(startOf(agent, cwd, project)) };
  };
  return <><ProjectRows icon={icon} workspaces={workspaces} bare={bare} row={row} />
    {!bare && <>{workspaces.length > 0 && <hr />}<MenuRow icon={icon} name="session" title="不用工作空间" {...row()} /></>}</>;
}
