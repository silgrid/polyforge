import type { ReactNode } from 'react';
import type { Agent, AgentHandover as Lines, AgentPicks as Picks, AgentsReply } from '@polyforge/contract';
import { FoldedMarkdown } from '../../../kit/FoldedMarkdown.tsx';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import { AgentHandover } from './AgentHandover.tsx';
import type { LineInput } from './AgentHandover.tsx';
import { AgentModels, AgentPicks, CallSwitch, DutySwitch, Field, Setting, ShareSwitch, useWhole } from './AgentPicks.tsx';

export type AgentSettingsHost = {
  harnessCatalogs?: SettingsHarnessCatalogs; sessionDefaults?: readonly SettingsHarnessDefaults[]; hostHandover?: AgentsReply['handover']; publicSessions: boolean;
  saving: boolean; hold: (save: () => Promise<unknown>) => Promise<void>;
};

const fixedSettings = [['公开给队友', '一直公开'], ['权限', '只读'], ['长期值守', '持续开启，过长时自动切换新会话']] as const;

export const FixedText = ({ text }: { text: string }) =>
  <section className="agents-card" aria-label="主机固定的一段">
    <header><h2>主机固定的一段</h2><small className="agents-note">附加在末尾，不可修改</small></header>
    <FoldedMarkdown text={text} asWritten />
  </section>;

export function FixedSettings({ agent: { models = [] }, harnessCatalogs, sessionDefaults, saving, hold, onPicks }:
  Pick<AgentSettingsHost, 'harnessCatalogs' | 'sessionDefaults' | 'saving' | 'hold'> & { agent: Picks; onPicks: (picks: Picks) => Promise<unknown> }) {
  const change = useWhole(models, models => hold(() => onPicks({ models: models.length ? models : undefined })));
  return <section className="agents-card agents-settings" aria-label="设置"><header><h2>设置</h2></header>
    <Setting title="模型" busy={saving}>
      <AgentModels
        models={models}
        harnessCatalogs={harnessCatalogs}
        sessionDefaults={sessionDefaults}
        unset="跟随主机：使用第一个已安装的 Harness 及其默认模型。"
        onChange={change}
      />
    </Setting>
    <Setting title="固定设置">
      {fixedSettings.map(([label, value]) => <Field key={label} label={label}><span className="pf-inline-control">{value}</span></Field>)}
      <small>全主机仅有此一个联络员，只负责转信、不执行操作，因此这些设置固定不变。</small>
    </Setting>
  </section>;
}

export function AgentSettings({ agent, harnessCatalogs, sessionDefaults, hostHandover, publicSessions, saving, hold, onPicks, onLines, onCall, onShare, onDuty, timers, listeners, input }: AgentSettingsHost & {
  agent: Picks & Pick<Agent, 'handover' | 'callable' | 'public' | 'onDuty'>; onPicks: (picks: Picks) => Promise<unknown>; onLines: (next: (lines: Lines) => Lines) => Promise<void>;
  onCall: (callable: boolean) => Promise<void>; onShare: (shared: boolean) => Promise<void>; onDuty: (onDuty: boolean) => Promise<void>; timers?: ReactNode; listeners?: ReactNode; input?: LineInput;
}) {
  return <section className="agents-card agents-settings" aria-label="设置"><header><h2>设置</h2></header>
    <AgentPicks agent={agent} busy={saving} harnessCatalogs={harnessCatalogs} sessionDefaults={sessionDefaults} onChange={picks => hold(() => onPicks(picks))} />
    <Setting title="怎么用"><DutySwitch checked={agent.onDuty ?? false} onChange={onDuty} /><CallSwitch checked={agent.callable ?? false} onChange={onCall} /><ShareSwitch checked={agent.public ?? publicSessions} onChange={onShare} />{timers}{listeners}</Setting>
    <Setting title="会话太长时" busy={!input && saving}><AgentHandover own={agent.handover} onDuty={agent.onDuty} host={hostHandover} change={next => hold(() => onLines(next))} input={input} /></Setting>
  </section>;
}
