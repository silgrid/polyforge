import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { listMachines, setPrimary } from './users-client.ts';
import type { Machines } from './users-client.ts';
import { useReadAgain } from '../kit/after-outage.ts';
import { connectionLost } from '../kit/host-login.ts';
import { InlineSelect } from '../kit/settings/inline.tsx';
import { Button, Empty, useSettingsAction } from '../kit/settings/ui.tsx';
import { ErrorDetail } from '../kit/ui/index.ts';
import { Advanced, SettingBlock, SettingRow } from '@polyforge/ui/kit/components';

export function useList<T>(profile: string, read: (profile: string, signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [revision, update] = useState(0);
  const reload = () => update(n => n + 1);
  const lost = useReadAgain(reload);
  useEffect(() => {
    const request = new AbortController();
    setError(undefined);
    setData(undefined);
    read(profile, request.signal).then(value => {
      if (!request.signal.aborted) setData(value);
    }, reason => { if (!request.signal.aborted) connectionLost(reason) ? lost() : setError(errorText(reason)); });
    return () => request.abort();
  }, [profile, read, revision, lost]);
  return { data, reload, error };
}

const machineLabel = (data: Machines, id: string) => data.current?.id === id ? `${id}（本机 · ${data.current.hostname}）` : id;

function MachinesList({ profile }: { profile: string }) {
  const { data, reload, error } = useList(profile, listMachines);
  const action = useSettingsAction();
  const status = error ? <ErrorDetail>{error} <Button onClick={reload}>重试</Button></ErrorDetail>
    : !data ? <p role="status">正在读取…</p> : action.error && <ErrorDetail detail={action.detail}>{action.error}</ErrorDetail>;
  return <>{status && <SettingBlock>{status}</SettingBlock>}{data && <>
    <SettingRow label="当前主主机"><span className="pf-set-value">{data.primary_machine_id ? machineLabel(data, data.primary_machine_id) : '未设置'}</span></SettingRow>
    {!data.machines.length && <SettingBlock><Empty>暂无主机</Empty></SettingBlock>}
    {data.machines.map(machine => <SettingRow key={machine.id} label={<span>{machineLabel(data, machine.id)}{machine.stale && '（离线）'}</span>}>
      {data.primary_machine_id !== machine.id && <Button aria-label={`将 ${machine.id} 设为主主机`} disabled={action.pending}
        onClick={() => void action.run(async () => { await setPrimary(profile, machine.id); reload(); })}>设为主主机</Button>}
    </SettingRow>)}
  </>}</>;
}

/** Read once opened. */
export function HubManagement({ profile }: { profile: string }) {
  const [open, setOpen] = useState(false);
  return <Advanced title="主主机" open={open} onOpenChange={setOpen}>{open && <MachinesList key={profile} profile={profile} />}</Advanced>;
}

export function PrimaryMachine({ profile }: { profile: string }) {
  const { data, reload, error } = useList(profile, listMachines);
  return <SettingRow label="主主机" error={error}>
    {data ? <InlineSelect layout="bare" label="主主机" value={data.primary_machine_id || undefined} placeholder="未设置"
      options={data.machines.map(machine => ({ value: machine.id, label: `${machineLabel(data, machine.id)}${machine.stale ? '（离线）' : ''}` }))}
      onChange={id => setPrimary(profile, id).then(() => {})} />
      : error ? <Button size="small" onClick={reload}>重试</Button> : <span className="pf-set-value" role="status">正在读取…</span>}
  </SettingRow>;
}
