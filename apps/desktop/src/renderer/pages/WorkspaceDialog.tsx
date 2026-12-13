import { useEffect, useState, type ComponentProps } from 'react';
import { WorkspaceAdd, type ListFolders } from '@polyforge/ui/workspace';
import type { WorkstationId } from '../../shared/client-app-bridge.ts';
import { remoteInstallBridge, settleRemote, workstationsBridge } from '../client-workstations.ts';

function useFolderSource(): ListFolders | undefined {
  const [source, setSource] = useState<{ host: WorkstationId }>();
  useEffect(() => {
    const remote = remoteInstallBridge(), hosts = workstationsBridge();
    if (!remote?.listDirectories || !hosts) return;
    let active = true;
    void Promise.all([hosts.list(), remote.targets()]).then(([rows, targets]) => {
      const row = rows.find(item => item.current && !item.local);
      if (active && row && Object.hasOwn(targets, row.id)) setSource({ host: row.id });
    }, () => {});
    return () => { active = false; };
  }, []);
  const list = remoteInstallBridge()?.listDirectories;
  return source && list ? path => settleRemote(() => list(source.host, path)) : undefined;
}

export function WorkspaceDialog(props: ComponentProps<typeof WorkspaceAdd>) {
  const folders = useFolderSource();
  return <WorkspaceAdd {...props} folders={folders} />;
}
