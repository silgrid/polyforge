import type { Agent, Session, Workspace } from '@polyforge/contract';
import { MenuRow, ProjectRows, projectsIn } from '../../kit/MenuPopup.tsx';
import type { AgentsIcon } from './agents.ts';

export { ProjectRows };

export type AgentStart = { agent: string; cwd?: string; project?: string; opening?: string };

export const placeOf = (workspaces: Workspace[], key: string) =>
  workspaces.find(item => projectsIn(item).some(row => row.key === key))?.name ?? '未绑定工作空间';
export const startOf = ({ id, opening, openings }: Agent, cwd?: string, project?: string): AgentStart =>
  ({ agent: id, cwd, project, opening: (project && openings?.[project]) ?? opening });

export const onDutyNow = '正在值守，点击打开';
export const onDutyAt = ({ id }: Agent, sessions: readonly Session[], cwd?: string) =>
  sessions.some(row => row.onDuty && row.agent?.id === id && (cwd ? row.workspace === cwd : row.general));
/** The project of a session that is not asked for one: the only one bound. */
export const onlyProject = (workspace?: Workspace) => {
  const projects = workspace ? projectsIn(workspace) : [];
  return projects.length === 1 ? projects[0]!.key : undefined;
};

export function AgentPlaces({ icon, agent, sessions, workspaces, bare, onPick }: {
  icon: AgentsIcon; agent: Agent; sessions: readonly Session[]; workspaces: Workspace[]; bare?: boolean; onPick: (start: AgentStart) => void;
}) {
  const row = (cwd?: string, project?: string) => {
    const where = cwd ? project || agent.onDuty ? '' : '未绑定项目 · ' : '在主机根目录打开 · ';
    const note = onDutyAt(agent, sessions, cwd)
      ? onDutyNow
      : (project && agent.openings?.[project]) ?? `${where}${agent.opening ? '使用默认开场消息' : '等你先说'}`;
    return {
      note,
      run: () => onPick(startOf(agent, cwd, project)),
    };
  };
  return <>{agent.onDuty ? workspaces.map(item => <MenuRow key={item.path} icon={icon} name="folder" title={item.name} {...row(item.path, onlyProject(item))} />)
    : <ProjectRows icon={icon} workspaces={workspaces} bare={bare} row={row} />}
    {!bare && <>{workspaces.length > 0 && <hr />}<MenuRow icon={icon} name="session" title="不用工作空间" {...row()} /></>}</>;
}
