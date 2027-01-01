import { useState } from 'react';
import { harnessLabel } from '@polyforge/contract';
import { ErrorDetail, SettingBlock, SettingsSection } from '@polyforge/ui/kit/components';
import { useAgents } from '../agents.ts';
import type { AgentsClient } from '../agents.ts';
import { AgentModels, firstHarness, useWhole } from './AgentPicks.tsx';
import type { Host } from './AgentPicks.tsx';
import './agents-page.css';

export function LiaisonModels({ client, harnessCatalogs, sessionDefaults }: Host & { client: AgentsClient }) {
  const { agents, error, change } = useAgents(client);
  const liaison = agents.find(({ id }) => id === 'liaison');
  const [saving, setSaving] = useState(false);
  const { models = [] } = liaison ?? {};
  const save = useWhole(models, async models => {
    setSaving(true);
    try { await change({ action: 'change', id: 'liaison', change: { picks: { models: models.length ? models : undefined } } }); }
    finally { setSaving(false); }
  });
  const usual = firstHarness(sessionDefaults);
  return <SettingsSection id="liaison-models" title="联络员的模型"><SettingBlock className="agents-settings liaison-models">
    <section inert={saving}>{error ? <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>
      : !liaison ? <p className="agents-note" role="status">正在读取…</p>
      : <AgentModels models={models} harnessCatalogs={harnessCatalogs} sessionDefaults={sessionDefaults} onChange={save}
        unset={`未设置：使用${usual ? ` ${harnessLabel(usual.harness)} ` : '第一个已安装的 Harness '}及其默认模型。`} />}</section>
  </SettingBlock></SettingsSection>;
}
