import { useMemo, useState } from 'react';
import { WorkflowEditor } from '@polyforge/ui';
import { usePhone, addWorkspaceElsewhere } from '@polyforge/ui/kit/browser';
import { Button, EmptyState, ScopePicker, ScopeState, useScope, type ScopeActions } from '@polyforge/ui/kit/components';
import { pageLanes } from '../lanes.ts';
import { openingOf } from '../lane-analysis-client.ts';
import { LaneAnalysisDialog } from '../workflow-analysis.tsx';
import '../work-items-view.css';
import '../workflow-view.css';

export function WorkflowPage({ initialWorkspace, revision, blocked, onImprove, ...actions }: ScopeActions & {
  initialWorkspace?: string; revision?: number; blocked?: string;
  onImprove?: (path: string, prompt: string) => void;
}) {
  const scope = useScope({ workspace: initialWorkspace }, 'pair', !blocked, revision);
  const workspace = scope.workspace?.path;
  const project = scope.option?.project ?? '';
  const client = useMemo(() => workspace ? pageLanes({ workspace, project }) : undefined, [workspace, project]);
  const [analysis, analyze] = useState<string>();
  const phone = usePhone();
  const places = workspace ? scope.options.flatMap(item => item.project ? [{ workspace, project: item.project, profile: item.profile }] : []) : [];
  places.sort((a, b) => Number(b.project === project) - Number(a.project === project));
  return <main className="work-workspace wf-page" aria-label="工作流" tabIndex={-1}>
    <div className="work-content wf-content">
      {blocked ? <EmptyState actions={actions.configure && <Button onClick={actions.configure.run}>{actions.configure.label}</Button>}>{blocked}</EmptyState>
        : scope.status.kind === 'empty' && scope.status.need === 'workspace'
          ? <EmptyState actions={!phone && actions.addWorkspace && <Button onClick={actions.addWorkspace}>添加工作空间</Button>}>
            尚未添加工作空间：工作流按工作空间查看。{phone && <span>{addWorkspaceElsewhere}</span>}
          </EmptyState>
          : !client || scope.status.kind === 'error' ? <ScopeState scope={scope} {...actions} /> : <>
            <header className="work-page-head"><h1>工作流</h1><ScopePicker scope={scope} /></header>
            <WorkflowEditor key={scope.key} client={client} readOnly={phone} registry={!!project}
              onAnalyze={places.length ? analyze : undefined} />
            {analysis && places.length > 0 && <LaneAnalysisDialog lane={analysis} places={places} readOnly={phone}
              onClose={() => analyze(undefined)} onImprove={!phone && onImprove ? (place, suggestions) => {
                analyze(undefined);
                onImprove(place.workspace, openingOf(analysis, suggestions));
              } : undefined} />}
          </>}
    </div>
  </main>;
}
