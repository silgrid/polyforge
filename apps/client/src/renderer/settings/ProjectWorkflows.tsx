import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '../../shared/contract.ts';
import { ConfirmActionDialog, useConfirmAction } from '../ui/index.ts';
import { readInstalls, uninstallWorkflow } from '../workflow-client.ts';
import type { InstallRow } from '../workflow-client.ts';
import { InstallDialog } from '../workflow-install.tsx';
import { Button, Empty, Help, ReadState, Section } from './ui.tsx';
import { connectionLost } from '../host-login.ts';
import { useReadAgain } from '../after-outage.ts';

type Read = { loading: boolean; registry?: 'ok' | 'absent' | 'unavailable'; issue?: string; installs?: InstallRow[]; error?: string };

/**
 * 设置 › AIHub › 项目 › 工作流 (inv/dev31/workflow-design.md §5.3, §5.8): the public workflows this project installed — the
 * version its new work items pin, a newer version (「升级…」: the diff vN → vM and the re-pin of its unclaimed work items),
 * its author's delete — and 「卸载」 (pinned work items keep running it; a new one can no longer choose it). A writer of
 * the project (or an admin) changes them; a phone has no 项目 page (polyforge#318). An AIHub too old for public workflows says so.
 */
export function ProjectWorkflows({ profile, project, hub, canWrite, read: detailRead }: {
  profile: string; project: string; hub: string; canWrite: boolean;
  /** The project detail this section belongs to: each new read of it (the page's 刷新, a write) reads the installs again. */
  read: unknown;
}) {
  const [read, setRead] = useState<Read>({ loading: true });
  const [upgrading, setUpgrading] = useState<InstallRow>();
  const removing = useConfirmAction<InstallRow>();
  const reading = useRef<AbortController>(undefined);
  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => load());
  const load = useCallback(() => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setRead(previous => ({ ...previous, loading: true }));
    readInstalls(profile, project, controller.signal).then(value => { if (!controller.signal.aborted) setRead({ loading: false, ...value }); },
      error => {
        if (controller.signal.aborted) return;
        if (connectionLost(error)) lost();
        else setRead({ loading: false, error: errorText(error) });
      });
  }, [profile, project, lost]);
  useEffect(() => {
    load();
    return () => reading.current?.abort();
  }, [load, detailRead]);
  const writable = canWrite && read.registry === 'ok';
  const installs = read.installs ?? [];
  const asked = removing.subject;
  return <Section title={`工作流（${installs.length}）`} scope={{ aihub: hub }} id="workflows">
    {read.error ? <ReadState loading={false} error={`无法读取已安装的工作流：${read.error}`} what="工作流" onRetry={load} />
      : read.registry && read.registry !== 'ok' ? <Help>{read.issue}</Help>
        : !read.installs ? <ReadState loading what="工作流" />
          : <>
            <Help>{!canWrite ? '项目的可写成员才能安装、升级或卸载工作流。'
                : '安装决定这个项目的新工单能选哪些公共工作流、钉哪一版；在「工作流」页的公共目录里安装。'}</Help>
            {installs.length ? <ul className="pf-projects-workflows" aria-label="已安装的工作流">{installs.map(row => <li key={row.name} data-workflow={row.name}>
              <span className="pf-settings-grow"><strong>{row.name}</strong> v{row.version}
                {row.status === 'deleted' ? <small className="pf-settings-badge" data-tone="red">作者已删除，不再更新</small>
                  : row.latest > row.version ? <small className="pf-settings-badge" data-tone="amber">有新版本 v{row.latest}</small> : null}</span>
              {writable && row.status !== 'deleted' && row.latest > row.version && <Button size="small" onClick={() => setUpgrading(row)}>升级…</Button>}
              {writable && <Button size="small" onClick={() => removing.ask(row)}>卸载</Button>}
            </li>)}</ul> : <Empty>这个项目还没有安装公共工作流。</Empty>}
          </>}
    {upgrading && <InstallDialog profile={profile} hub={hub} name={upgrading.name} version={upgrading.latest} projects={[project]}
      onClose={() => setUpgrading(undefined)} onDone={() => { setUpgrading(undefined); load(); }} />}
    {asked && <ConfirmActionDialog action={removing} title={`从项目 ${project} 卸载 ${asked.name}？`} confirmLabel="卸载"
      points={[`已钉住 ${asked.name} 的工单照常执行；这个项目的新工单不能再选它。`, '以后可以在「工作流」页的公共目录里重新安装。']}
      result={`已从项目 ${project} 卸载 ${asked.name}`}
      onConfirm={async row => { await uninstallWorkflow({ profile, project, name: row.name }); }} done={load} />}
  </Section>;
}
