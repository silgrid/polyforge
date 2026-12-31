import { errorText, type LaneAgent } from '@polyforge/contract';
import { formatAgent, parseAgent } from '@polyforge/workflow/model';
import { ErrorDetail, Field, InlineSelect, SafeSessionMarkdown, SettingRow, choices } from '@polyforge/ui/kit/components';
import { chainText } from '@polyforge/ui/models';
import { agentAccess, laneBodyText } from '../index.ts';
import { FollowChain, followText, type OwnSettings } from './workflow-projects.tsx';

export function readAgent(md: string | undefined): { agent: LaneAgent; error?: string } {
  const prompt = laneBodyText(md ?? '');
  try { return { agent: { ...parseAgent(md), prompt } }; } catch (error) { return { agent: { prompt }, error: errorText(error) }; }
}

export function WorkflowAgent({ md, settings: { catalogs, hostModels, onOpenConnections }, locked, onChange }: {
  md?: string; settings: OwnSettings; locked?: boolean; onChange?: (md: string) => void;
}) {
  const { agent, error } = readAgent(md), { prompt, models, access } = agent;
  const host = { label: '主机', models: hostModels };
  const change = (patch: Partial<LaneAgent>) => onChange?.(formatAgent({ ...agent, ...patch }));
  return <section className="wf-agent" aria-label="启动智能体">
    <h2>启动智能体</h2>
    <p className="wf-muted">每次运行这个工作流都由它来跑。流水线怎么并行、什么时候返工，写在这里。</p>
    {error && <ErrorDetail className="wf-error">{error}</ErrorDetail>}
    {onChange ? <Field label="提示词"><textarea aria-label="提示词" rows={8} disabled={locked} value={prompt} placeholder="接在内置手册后面。空着就只用内置的。"
      onChange={event => change({ prompt: event.target.value })} /></Field>
      : prompt.trim() ? <div className="wf-markdown"><SafeSessionMarkdown text={prompt} /></div> : <p>没有另外写，只用内置手册。</p>}
    <div className="wf-own-set pf-inline-scope">
      {onChange ? <>
        <FollowChain label="模型" own={models} source={host} catalogs={catalogs} pending={locked} addLabel="添加模型" removeTitle="从启动智能体的模型里删除？"
          onWrite={async next => change({ models: next && [...next] })} onOpenConnections={onOpenConnections} />
        <SettingRow label={<>权限<small>「只看」只拦改文件的工具，命令里写的文件拦不住。</small></>}>
          <InlineSelect label="权限" layout="bare" value={access ?? 'allow-all'} options={choices(Object.entries(agentAccess))} disabled={locked}
            onChange={value => change({ access: value === 'look' ? value : undefined })} />
        </SettingRow>
      </> : <>
        <SettingRow label="模型"><span className="pf-set-value">
          {models?.length ? models.map(model => chainText(model, catalogs)).join('，再 ') : followText(host, catalogs)}</span></SettingRow>
        <SettingRow label="权限"><span className="pf-set-value">{agentAccess[access ?? 'allow-all']}</span></SettingRow>
      </>}
    </div>
  </section>;
}
