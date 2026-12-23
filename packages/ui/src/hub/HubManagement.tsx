import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { listKeys, listMachines, revokeKey, setPrimary } from './users-client.ts';
import { Button, Empty, useSettingsAction } from '../kit/settings/ui.tsx';
import { ErrorDetail } from '../kit/ui/index.ts';
import { Advanced, SettingBlock, SettingRow } from '@polyforge/ui/kit/components';

function useList<T>(profile: string, read: (profile: string, signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [revision, update] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    setError(undefined);
    setData(undefined);
    read(profile, request.signal).then(value => {
      if (!request.signal.aborted) setData(value);
    }, reason => { if (!request.signal.aborted) setError(errorText(reason)); });
    return () => request.abort();
  }, [profile, read, revision]);
  const reload = () => update(n => n + 1);
  const action = useSettingsAction();
  const status = error ? <ErrorDetail>{error} <Button onClick={reload}>重试</Button></ErrorDetail>
    : !data ? <p role="status">正在读取…</p> : action.error && <ErrorDetail detail={action.detail}>{action.error}</ErrorDetail>;
  return { data, reload, action, status };
}

function KeyList({ profile, onChange }: { profile: string; onChange: () => void }) {
  const { data, action, reload, status } = useList(profile, listKeys);
  const [confirm, select] = useState<string>();
  return <>{status && <SettingBlock>{status}</SettingBlock>}{!data?.length && data && <SettingBlock><Empty>暂无密钥</Empty></SettingBlock>}
    {data?.map(key => <SettingRow key={key.id} label={<span><code className="pf-set-mono">{key.id}</code>{' '}
      <span className="pf-set-value">{key.user_id} · {key.project_id || '全部项目'}</span></span>}>
      {key.revoked_at ? '已吊销' : confirm === key.id ? <>
        <Button disabled={action.pending} onClick={() => select(undefined)}>取消</Button>
        <Button disabled={action.pending} onClick={() => void action.run(async () => {
          await revokeKey(profile, key.id);
          select(undefined);
          reload();
          onChange();
        })}>确认吊销</Button>
      </> : <Button aria-label={`吊销 ${key.id}`} disabled={action.pending} onClick={() => select(key.id)}>吊销</Button>}
    </SettingRow>)}
  </>;
}

function MachinesList({ profile }: { profile: string }) {
  const { data, action, reload, status } = useList(profile, listMachines);
  const label = (id: string) => data?.current?.id === id ? `${id}（本机 · ${data.current.hostname}）` : id;
  return <>{status && <SettingBlock>{status}</SettingBlock>}{data && <>
    <SettingRow label="当前主主机"><span className="pf-set-value">{data.primary_machine_id ? label(data.primary_machine_id) : '未设置'}</span></SettingRow>
    {!data.machines.length && <SettingBlock><Empty>暂无主机</Empty></SettingBlock>}
    {data.machines.map(machine => <SettingRow key={machine.id} label={<span>{label(machine.id)}{machine.stale && '（离线）'}</span>}>
      {data.primary_machine_id !== machine.id && <Button aria-label={`将 ${machine.id} 设为主主机`} disabled={action.pending}
        onClick={() => void action.run(async () => { await setPrimary(profile, machine.id); reload(); })}>设为主主机</Button>}
    </SettingRow>)}
  </>}</>;
}

export function HubManagement({ profile, onKeysChanged }: { profile: string; onKeysChanged?: () => void }) {
  const [open, setOpen] = useState(false);
  return <Advanced title={onKeysChanged ? 'API 密钥' : '主主机'} open={open} onOpenChange={setOpen}>
    {open && (onKeysChanged ? <KeyList key={profile} profile={profile} onChange={onKeysChanged} />
      : <MachinesList key={profile} profile={profile} />)}
  </Advanced>;
}
