import { errorText, type LaneAgent } from '@polyforge/contract';
import { formatAgent, parseAgent } from '@polyforge/workflow/model';
import { ErrorDetail, Field, InlineSelect, SafeSessionMarkdown, SettingRow, choices } from '@polyforge/ui/kit/components';
import { chainText } from '@polyforge/ui/models';
import { agentAccess, laneBodyText, piDefault } from '../index.ts';
import { FollowChain, followText, type OwnSettings } from './workflow-projects.tsx';

export function readAgent(md = ''): { agent?: LaneAgent; error?: string } {
  try {
    return { agent: { ...parseAgent(md), prompt: laneBodyText(md) } };
  } catch (error) { return { error: errorText(error) }; }
}

function AgentView({ agent: { prompt, models, access }, settings: { catalogs, hostModels } }: { agent: LaneAgent; settings: OwnSettings }) {
  const own = models?.map(model => chainText(model, catalogs)).join('，再 ') || piDefault;
  return <>
    {prompt.trim() ? <div className="wf-markdown"><SafeSessionMarkdown text={prompt} /></div> : <p>没有另外写，只用内置手册。</p>}
    <div className="wf-own-set pf-inline-scope">
      <SettingRow label="模型"><span className="pf-set-value">{models ? own : followText({ label: '主机', models: hostModels }, catalogs)}</span></SettingRow>
      <SettingRow label="权限"><span className="pf-set-value">{agentAccess[access ?? 'allow-all']}</span></SettingRow>
    </div>
  </>;
}

function AgentForm({ agent, settings: { catalogs, hostModels, onOpenConnections }, locked, onChange }: {
  agent: LaneAgent; settings: OwnSettings; locked?: boolean; onChange: (md: string) => void;
}) {
  const change = (patch: Partial<LaneAgent>) => onChange(formatAgent({ ...agent, ...patch }));
  return <>
    <Field label="提示词"><textarea aria-label="提示词" rows={8} disabled={locked} value={agent.prompt} placeholder="接在内置手册后面。空着就只用内置的。"
      onChange={event => change({ prompt: event.target.value })} /></Field>
    <div className="wf-own-set pf-inline-scope">
      <FollowChain label="模型" own={agent.models} source={{ label: '主机', models: hostModels }} catalogs={catalogs} pending={locked}
        addLabel="添加模型" removeTitle="从启动智能体的模型里删除？"
        onWrite={async next => change({ models: next && [...next] })} onOpenConnections={onOpenConnections} />
      <SettingRow label={<>权限<small>「只读」只拦改文件的工具，命令里写的文件拦不住。</small></>}>
        <InlineSelect label="权限" layout="bare" value={agent.access ?? 'allow-all'} options={choices(Object.entries(agentAccess))} disabled={locked}
          onChange={value => change({ access: value === 'look' ? value : undefined })} />
      </SettingRow>
    </div>
  </>;
}

function BrokenAgent({ md, locked, onChange }: { md: string; locked?: boolean; onChange?: (md: string) => void }) {
  if (!onChange) return <pre className="wf-agent-file">{md}</pre>;
  return <Field label="AGENT.md 原文" hint="修好开头两个 --- 之间的部分即可继续分项编辑。">
    <textarea aria-label="AGENT.md 原文" rows={12} disabled={locked} value={md} onChange={event => onChange(event.target.value)} />
  </Field>;
}

export function WorkflowAgent({ md = '', settings, locked, ticket = true, onChange }: {
  md?: string; settings: OwnSettings; locked?: boolean; ticket?: boolean; onChange?: (md: string) => void;
}) {
  const { agent, error } = readAgent(md);
  return <section className="wf-agent" aria-label="启动智能体">
    <h2>启动智能体</h2>
    <p className="wf-muted">每次运行这个工作流都由它负责调度。流水线怎么并行、什么时候{ticket ? '返工' : '退回'}，写在这里。</p>
    {error && <ErrorDetail className="wf-error">{error}</ErrorDetail>}
    {!agent && <BrokenAgent md={md} locked={locked} onChange={onChange} />}
    {agent && !onChange && <AgentView agent={agent} settings={settings} />}
    {agent && onChange && <AgentForm agent={agent} settings={settings} locked={locked} onChange={onChange} />}
  </section>;
}
