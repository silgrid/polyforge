import { useEffect, useState } from 'react';
import { errorText, handoverRanges, inRange, rangeText } from '@polyforge/contract';
import { readButlers, saveHandover, type HandoverLines } from './butler-client.ts';
import { InlineField, InlineSwitch } from '@polyforge/ui/kit/components';
import { SettingRow, SettingsSection, SettingBlock } from '@polyforge/ui/kit/components';
import { usePhone } from '@polyforge/ui/kit/browser';

type Read = { value?: HandoverLines & { handoverThreshold: number }; error?: string };
function useHandover(connected: boolean) {
  const [read, setRead] = useState<Read>();
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    void readButlers(controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ value }); },
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [connected]);
  const save = async (change: Parameters<typeof saveHandover>[0]) => { setRead({ value: await saveHandover(change) }); };
  const number = (name: keyof typeof handoverRanges, label: string, mono?: boolean) => <InlineField layout="bare" label={label} inputMode="numeric" mono={mono}
    value={String(read?.value?.[name] ?? '')} validate={value => /^\d+$/.test(value) && inRange(handoverRanges[name], Number(value)) ? undefined : rangeText(handoverRanges[name])}
    onSave={read?.value && (value => save({ [name]: Number(value) }))} />;
  const lines = <><SettingRow label="会话自动交接" help="会话太长时，做完手上的事就自动换到新会话；有定时任务的只提醒。关了都只提醒。">
    <InlineSwitch label="会话自动交接" layout="bare" checked={read?.value?.auto === true} onChange={read?.value && (auto => save({ auto }))} />
  </SettingRow>
  {read?.value && <><SettingRow label="消息条数" help="和左侧栏的「N 条」是同一个数，填 0 不看这一条。">{number('messages', '消息条数')}</SettingRow>
    <SettingRow label="记录文件大小（MB）" help="先到哪条算哪条，填 0 不看这一条。">{number('megabytes', '记录文件大小（MB）')}</SettingRow></>}</>;
  return { read, number, lines };
}

export function SettingsButler({ connected = true }: { connected?: boolean }) {
  const phone = usePhone(), { read, number, lines } = useHandover(connected);
  const label = phone ? '交接阈值' : '启动智能体换会话（tokens）';
  const row = <SettingRow label={label} error={phone ? undefined : read?.error} help={phone && '上下文约到这个值（tokens）时，启动智能体交接给新会话。'}>
    {number('handoverThreshold', label, phone)}
  </SettingRow>;
  return !phone ? <>{row}{lines}</> : <SettingsSection title="自动运行" id="butlers"
    help="每张运行中的工单有一个启动智能体；需要你决定的事会在「运行中的工作流」中询问。">
    {!read ? <SettingBlock><p className="pf-settings-muted" role="status">正在读取交接阈值…</p></SettingBlock>
      : read.error !== undefined ? <SettingBlock><p className="pf-settings-error" role="alert">无法读取交接阈值：{read.error}</p></SettingBlock> : row}
  </SettingsSection>;
}

/** On a phone the ticket butlers' line stands with the AIHubs, this one with the host. */
export function PhoneHandover({ connected }: { connected: boolean }) {
  const { read, lines } = useHandover(connected);
  return <SettingsSection title="换会话">{read?.error === undefined ? lines
    : <SettingBlock><p className="pf-settings-error" role="alert">{read.error}</p></SettingBlock>}</SettingsSection>;
}
