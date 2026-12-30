import { handoverRanges, inRange, rangeText } from '@polyforge/contract';
import type { AgentHandover as Lines, AgentsReply } from '@polyforge/contract';
import { InlineField } from '@polyforge/ui/kit/components';
import { Field, follow, Pick, useWhole } from './AgentPicks.tsx';

export function AgentHandover({ own = {}, host, onChange }: { own?: Lines; host?: AgentsReply['handover']; onChange: (lines: Lines) => Promise<unknown> }) {
  const change = useWhole(own, onChange);
  const number = (name: 'messages' | 'megabytes', label: string) => <Field label={label}>
    <InlineField layout="bare" label={label} inputMode="numeric" value={String(own[name] ?? '')} placeholder={`跟随主机${host ? `（${host[name] || '不看'}）` : ''}`}
      validate={value => !value || (/^\d+$/.test(value) && inRange(handoverRanges[name], Number(value))) ? undefined : rangeText(handoverRanges[name])}
      onSave={value => change(lines => ({ ...lines, [name]: value ? Number(value) : undefined }))} />
  </Field>;
  return <div className="agents-picks agents-handover">
    <Pick label="会话自动交接" value={own.auto === undefined ? '' : own.auto ? 'on' : 'off'} hint="会话太长时怎么办。"
      options={[follow, { value: 'on', label: '自动换到新会话' }, { value: 'off', label: '只提醒' }]}
      onChange={value => change(lines => ({ ...lines, auto: value ? value === 'on' : undefined }))} />
    <div className="agents-lines">{number('messages', '消息条数')}{number('megabytes', '文件大小（MB）')}</div>
  </div>;
}
