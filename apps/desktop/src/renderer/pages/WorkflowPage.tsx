import { useMemo } from 'react';
import type { LaneClient } from '@polyforge/contract';
import { WorkflowEditor } from '@polyforge/ui';
import { ScopePicker, ScopeState, useScope, type ScopeActions } from '@polyforge/ui/kit/components';

export type LaneClients = (scope: { workspace: string; hub: string; project: string }) => LaneClient;

export function WorkflowPage({ lanes, initialWorkspace, revision, ...actions }: ScopeActions & {
  lanes: LaneClients; initialWorkspace?: string; revision?: number;
}) {
  const scope = useScope({ workspace: initialWorkspace }, 'pair', true, revision);
  const workspace = scope.workspace?.path;
  const hub = scope.option?.profile;
  const project = scope.option?.project;
  const client = useMemo(() => workspace && hub && project ? lanes({ workspace, hub, project }) : undefined,
    [lanes, workspace, hub, project]);
  return <main className="workflows-view" aria-label="工作流">
    <ScopePicker scope={scope} />
    <ScopeState scope={scope} {...actions} />
    {scope.status.kind === 'ready' && client && <WorkflowEditor key={scope.key} client={client} />}
  </main>;
}
