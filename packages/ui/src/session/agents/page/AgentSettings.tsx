import { useState } from 'react';
import type { Agent, AgentHandover as Lines, AgentPicks as Picks, AgentsReply } from '@polyforge/contract';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import { AgentHandover } from './AgentHandover.tsx';
import type { LineInput } from './AgentHandover.tsx';
import { AgentPicks, DutySwitch, Setting, ShareSwitch } from './AgentPicks.tsx';

export type AgentSettingsHost = {
  harnessCatalogs?: SettingsHarnessCatalogs; sessionDefaults?: readonly SettingsHarnessDefaults[]; hostHandover?: AgentsReply['handover']; publicSessions: boolean;
};

export function AgentSettings({ agent, harnessCatalogs, sessionDefaults, hostHandover, publicSessions, onPicks, onLines, onShare, onDuty, input }: AgentSettingsHost & {
  agent: Picks & Pick<Agent, 'handover' | 'public' | 'onDuty'>; onPicks: (picks: Picks) => Promise<unknown>; onLines: (next: (lines: Lines) => Lines) => Promise<void>;
  onShare: (shared: boolean) => Promise<void>; onDuty: (onDuty: boolean) => Promise<void>; input?: LineInput;
}) {
  const [saving, setSaving] = useState(false);
  async function change(next: (lines: Lines) => Lines) {
    setSaving(true);
    try { await onLines(next); }
    finally { setSaving(false); }
  }
  return <section className="agents-card agents-settings" aria-label="设置"><header><h2>设置</h2></header>
    <AgentPicks agent={agent} harnessCatalogs={harnessCatalogs} sessionDefaults={sessionDefaults} onChange={onPicks} />
    <Setting title="怎么用"><DutySwitch checked={agent.onDuty ?? false} onChange={onDuty} /><ShareSwitch checked={agent.public ?? publicSessions} onChange={onShare} /></Setting>
    <Setting title="会话太长时" busy={!input && saving}><AgentHandover own={agent.handover} onDuty={agent.onDuty} host={hostHandover} change={change} input={input} /></Setting>
  </section>;
}
