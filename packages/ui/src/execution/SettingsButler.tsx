import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { readButlers, saveHandoverThreshold } from './butler-client.ts';
import { InlineField } from '@polyforge/ui/kit/components';
import { SettingRow, SettingsSection, SettingBlock } from '@polyforge/ui/kit/components';
import { usePhone } from '@polyforge/ui/kit/browser';

/** 票管家换会话: the host's one handover threshold for all its ticket butlers, a row of 主机 › 运行; a phone's 「自动运行」 section under an AIHub. */
export function SettingsButler({ connected = true }: { connected?: boolean }) {
  const phone = usePhone();
  const [read, setRead] = useState<{ threshold?: number; error?: string }>();
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    void readButlers(controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ threshold: value.handoverThreshold }); },
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [connected]);
  const label = phone ? '交接阈值' : '票管家换会话（tokens）';
  const row = <SettingRow label={label} error={phone ? undefined : read?.error} help={phone && '上下文约到这个值（tokens）时，票管家交接给新会话。'}>
    <InlineField layout="bare" label={label} value={String(read?.threshold ?? '')} inputMode="numeric" mono={phone}
      validate={value => /^\d+$/.test(value) && Number(value) >= 50_000 && Number(value) <= 2_000_000 ? undefined : '请输入 50000 到 2000000 之间的整数。'}
      onSave={read?.threshold === undefined ? undefined : async value => { setRead({ threshold: await saveHandoverThreshold(Number(value)) }); }} />
  </SettingRow>;
  return !phone ? row : <SettingsSection title="自动运行" id="butlers"
    help="每张在跑的工单有一个票管家；需要你定的事会在「运行态」问你。">
    {!read ? <SettingBlock><p className="pf-settings-muted" role="status">正在读取交接阈值…</p></SettingBlock>
      : read.error !== undefined ? <SettingBlock><p className="pf-settings-error" role="alert">无法读取交接阈值：{read.error}</p></SettingBlock> : row}
  </SettingsSection>;
}
