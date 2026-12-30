import type { Agent, AgentHandover as Lines, AgentPicks as Picks, AgentsReply } from '@polyforge/contract';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import { AgentHandover } from './AgentHandover.tsx';
import type { LineInput } from './AgentHandover.tsx';
import { AgentPicks, CallSwitch, DutySwitch, Setting, ShareSwitch } from './AgentPicks.tsx';

export type AgentSettingsHost = {
  harnessCatalogs?: SettingsHarnessCatalogs; sessionDefaults?: readonly SettingsHarnessDefaults[]; hostHandover?: AgentsReply['handover']; publicSessions: boolean;
  saving: boolean; hold: (save: () => Promise<unknown>) => Promise<void>;
};

export function AgentSettings({ agent, harnessCatalogs, sessionDefaults, hostHandover, publicSessions, saving, hold, onPicks, onLines, onCall, onShare, onDuty, input }: AgentSettingsHost & {
  agent: Picks & Pick<Agent, 'handover' | 'callable' | 'public' | 'onDuty'>; onPicks: (picks: Picks) => Promise<unknown>; onLines: (next: (lines: Lines) => Lines) => Promise<void>;
  onCall: (callable: boolean) => Promise<void>; onShare: (shared: boolean) => Promise<void>; onDuty: (onDuty: boolean) => Promise<void>; input?: LineInput;
}) {
  return <section className="agents-card agents-settings" aria-label="设置"><header><h2>设置</h2></header>
    <AgentPicks agent={agent} busy={saving} harnessCatalogs={harnessCatalogs} sessionDefaults={sessionDefaults} onChange={picks => hold(() => onPicks(picks))} />
    <Setting title="怎么用"><DutySwitch checked={agent.onDuty ?? false} onChange={onDuty} /><CallSwitch checked={agent.callable ?? false} onChange={onCall} /><ShareSwitch checked={agent.public ?? publicSessions} onChange={onShare} /></Setting>
    <Setting title="会话太长时" busy={!input && saving}><AgentHandover own={agent.handover} onDuty={agent.onDuty} host={hostHandover} change={next => hold(() => onLines(next))} input={input} /></Setting>
  </section>;
}
