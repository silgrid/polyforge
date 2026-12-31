import type { ReactNode, RefObject } from 'react';
import { RunsScope, type CellRef } from '@polyforge/contract';
import { cellLabel } from '@polyforge/ui/kit/browser';
import { ChoiceSelect } from '@polyforge/ui/kit/components';
import { DownIcon } from '../kit/ui/icons.tsx';
import type { CardProject } from './cards.ts';

export const hubLabel = (cells: readonly CellRef[] | undefined, profile: string) => profile === RunsScope.hub ? '其他工作流' : cellLabel(cells, profile);
export type RunScope = { profile?: string; project?: string };
export const inScope = (scope: RunScope, { profile, project }: CardProject) =>
  (!scope.profile || scope.profile === profile) && (!scope.project || scope.project === project);

export function RunFilter({ projects, cells, cards, scope, onScope, pane }: {
  projects: readonly CardProject[];
  cells?: readonly CellRef[];
  cards: readonly CardProject[];
  scope: RunScope;
  onScope: (scope: RunScope) => void;
  pane: RefObject<HTMLElement | null>;
}) {
  const count = (of: RunScope) => cards.filter(card => inScope(of, card)).length;
  const hubs = [...new Set(projects.map(item => item.profile))].map(profile => ({ profile, hub: hubLabel(cells, profile) }))
    .sort((a, b) => a.hub.localeCompare(b.hub)).sort((a, b) => Number(a.profile === RunsScope.hub) - Number(b.profile === RunsScope.hub));
  const look = (pressed: boolean) => ({ className: 'run-project-tab', 'data-tap': true, 'aria-pressed': pressed });
  const tab = (of: RunScope, name: ReactNode, title?: string) => <button type="button" key={of.profile} {...look(scope.profile === of.profile)} title={title}
    onClick={() => onScope(of)}>{name} <small>{count(of)}</small></button>;
  return <div className="run-project-tabs" role="group" aria-label="按项目筛选卡片">
    {tab({}, '全部')}
    {hubs.map(({ profile, hub }) => {
      const own = projects.filter(item => item.profile === profile), pressed = scope.profile === profile;
      const name = <span style={{ minWidth: `min(3em, ${hub.length * .4}em)` }}>{hub}</span>;
      if (own.length === 1) return tab({ profile }, name, hub);
      const project = pressed ? scope.project : undefined, sum = count({ profile, project });
      return <ChoiceSelect key={profile} label={hub} within={pane} spoken={`${project ?? '全部项目'} ${sum}`} title={project ? `${hub} · ${project}` : hub}
        button={look(pressed)} value={pressed ? project ?? '' : undefined}
        summary={<>{name}{project && <><i> · </i><b>{project}</b></>} <small>{sum}</small><DownIcon /></>}
        onChange={next => onScope({ profile, ...(next && { project: next }) })}
        groups={[{ key: profile, choices: [{ value: '', label: '全部项目', count: count({ profile }) },
          ...own.map(item => ({ value: item.project, label: item.project, count: count(item) }))] }]} />;
    })}
  </div>;
}
