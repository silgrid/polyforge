import type {
  DashboardPage,
  DashboardRange,
  DashboardScope,
  HubOption,
} from './board.ts';
import { dashboardPages, hasScopeSwitch, projectKey, rangeChoices, scopeChoices } from './board.ts';

type Props = {
  page: DashboardPage;
  range: DashboardRange;
  project: string;
  scope: DashboardScope;
  hub?: string;
  hubs: readonly HubOption[];
  teamHubs: readonly HubOption[];
  liveCount: number;
  onRange: (range: DashboardRange) => void;
  onProject: (project: string) => void;
  onScope: (scope: DashboardScope) => void;
  onHub: (hub: string) => void;
  onLive: () => void;
};

function hubLabel(hub: HubOption): string {
  return hub.problem ? `${hub.name}（${hub.problem}）` : hub.name;
}

export function Filters({
  page, range, project, scope, hub, hubs, teamHubs, liveCount,
  onRange, onProject, onScope, onHub, onLive,
}: Props) {
  const spec = dashboardPages.find(item => item.id === page)!;
  const canSwitchScope = hasScopeSwitch(page);
  const teamMode = canSwitchScope && scope === 'team';
  const currentTeamHub = teamHubs.find(item => item.profile === hub);

  return <div className="board-filters" role="group" aria-label="筛选">
    <h2 className="board-title">
      <span>{spec.label}</span>
      {spec.localOnly && <small>这台主机</small>}
    </h2>
    <div className="pf-inline-segments" role="group" aria-label="看多久">
      {rangeChoices.map(choice => <button
        key={choice.id}
        type="button"
        aria-pressed={range === choice.id}
        onClick={() => onRange(choice.id)}
      >{choice.label}</button>)}
    </div>
    <select
      className="list-filter-select"
      aria-label="项目"
      value={project}
      onChange={event => onProject(event.target.value)}
    >
      <option value="">全部项目</option>
      {teamMode
        ? (currentTeamHub?.projects ?? []).map(name => <option
          key={projectKey(currentTeamHub!.profile, name)}
          value={projectKey(currentTeamHub!.profile, name)}
        >{name}</option>)
        : hubs.map(item => <optgroup key={item.profile} label={hubLabel(item)}>
          <option value={`hub:${item.profile}`}>{item.name}的全部</option>
          {item.projects.map(name => <option
            key={projectKey(item.profile, name)}
            value={projectKey(item.profile, name)}
          >{name}</option>)}
        </optgroup>)}
    </select>
    {canSwitchScope && <div className="pf-inline-segments" role="group" aria-label="看谁的">
      {scopeChoices.map(choice => <button
        key={choice.id}
        type="button"
        aria-pressed={scope === choice.id}
        onClick={() => onScope(choice.id)}
      >{choice.label}</button>)}
    </div>}
    {teamMode && teamHubs.length > 0 && <label className="hub-pick">
      <span>AIHub</span>
      <select
        className="list-filter-select"
        aria-label="AIHub"
        value={hub ?? ''}
        onChange={event => onHub(event.target.value)}
      >
        {teamHubs.map(item => <option key={item.profile} value={item.profile}>{hubLabel(item)}</option>)}
      </select>
    </label>}
    {!teamMode && <button type="button" className="board-live" onClick={onLive}>
      <i aria-hidden="true" />
      <span>{liveCount} 个智能体在跑</span>
    </button>}
  </div>;
}
