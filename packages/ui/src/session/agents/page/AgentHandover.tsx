import { handoverRanges, inRange, rangeText } from '@polyforge/contract';
import type { AgentHandover as Lines, AgentsReply } from '@polyforge/contract';
import type { ReactNode } from 'react';
import { InlineField } from '@polyforge/ui/kit/components';
import { Field, follow, Pick } from './AgentPicks.tsx';

type Line = 'messages' | 'megabytes';
export const lineProblem = (name: Line, value: string) =>
  !value || (/^\d+$/.test(value) && inRange(handoverRanges[name], Number(value))) ? undefined : rangeText(handoverRanges[name]);
export const withLine = (name: Line, value: string) => (lines: Lines): Lines => ({ ...lines, [name]: value ? Number(value) : undefined });

/** `input`: the field of a page that holds its text itself. */
export function AgentHandover({ own = {}, host, change, input }: { own?: Lines; host?: AgentsReply['handover'];
  change: (next: (lines: Lines) => Lines) => Promise<void>; input?: (name: Line, label: string, placeholder: string) => ReactNode }) {
  const followed = (name: Line) => `跟随主机${host ? `（${host[name] || '不看'}）` : ''}`;
  const number = (name: Line, label: string) => <Field label={label}>{input ? input(name, label, followed(name)) :
    <InlineField layout="bare" label={label} inputMode="numeric" value={String(own[name] ?? '')} placeholder={followed(name)}
      validate={value => lineProblem(name, value)} onSave={value => change(withLine(name, value))} />}
  </Field>;
  return <div className="agents-picks agents-handover">
    <Pick label="会话自动交接" value={own.auto === undefined ? '' : own.auto ? 'on' : 'off'} hint="会话太长时怎么办。"
      options={[follow, { value: 'on', label: '自动换到新会话' }, { value: 'off', label: '只提醒' }]}
      onChange={value => change(lines => ({ ...lines, auto: value ? value === 'on' : undefined }))} />
    <div className="agents-lines">{number('messages', '消息条数')}{number('megabytes', '文件大小（MB）')}</div>
  </div>;
}
