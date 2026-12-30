import type { CSSProperties } from 'react';
import type { ContextUsage, UsageCategory } from '@polyforge/contract';
import { harnessLabel } from '@polyforge/contract';
import type { Session } from '@polyforge/contract';
import { contextLevel } from './context-level.ts';
import type { Handover } from './Handover.tsx';
import { ageFacts } from './session-age.ts';

const tokenCount = new Intl.NumberFormat('zh-CN');
const share = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
const usagePercent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 });

const categoryNames: Record<string, string> = {
  system_prompt: '系统提示', system_tools: '系统工具', mcp_tools: 'MCP 工具', mcp_instructions: 'MCP 说明',
  custom_agents: '自定义 Agent', memory_files: '记忆文件', skills: '技能', messages: '消息',
};

const percentText = (ratio: number) => ratio > 0 && ratio < .0001 ? '<0.01%' : usagePercent.format(ratio);

function Categories({ rows, contextWindow, titleId }: { rows: UsageCategory[]; contextWindow?: number; titleId: string }) {
  const used = rows.filter(row => row.kind === 'used');
  const deferred = rows.filter(row => row.kind === 'deferred').reduce((sum, row) => sum + row.tokens, 0);
  if (!used.length && !deferred) return null;
  return <section className="session-context-section" aria-labelledby={titleId}>
    <h3 id={titleId}>上下文构成（估算）</h3>
    {used.length > 0 && <ul className="session-context-categories">
      {used.map(row => <li key={row.id}>
        <span>{categoryNames[row.id] ?? row.name}</span>
        <span>{tokenCount.format(row.tokens)}</span>
        {contextWindow ? <span>{share.format(row.tokens / contextWindow)}</span> : <span />}
      </li>)}
    </ul>}
    {deferred > 0 && <p className="session-context-note">另有延迟加载的工具定义 {tokenCount.format(deferred)} tokens，不占窗口</p>}
  </section>;
}

export function ContextUsageDetail({ usage, harness, titleId, age, handover, close }: {
  usage?: ContextUsage; harness: Session['harness']; titleId: string; age?: Session['age']; handover?: Handover; close?: () => void;
}) {
  const label = harnessLabel(harness), facts = ageFacts(age);
  const { usedTokens, contextWindow, stats } = usage ?? {};
  const { model, autoCompact, categories, totals } = stats ?? {};
  const ratio = usedTokens !== undefined && contextWindow ? Math.min(usedTokens / contextWindow, 1) : undefined;
  const mark = typeof autoCompact === 'number' && contextWindow && autoCompact < contextWindow ? autoCompact / contextWindow : undefined;
  const cached = totals ? totals.cacheRead + totals.cacheWrite : 0;
  const prompted = totals ? totals.input + cached : 0;
  const reported = usedTokens !== undefined || contextWindow !== undefined || stats !== undefined;
  return <>
    <h2 id={titleId}>上下文用量</h2>
    <p className="session-context-subtitle">{model ? `${label} · ${model}` : label}</p>
    {!reported && <p>发送消息并收到回复后显示用量。</p>}
    {(usedTokens !== undefined || contextWindow !== undefined) && <div className="session-context-total">
      <p>
        <strong>{usedTokens === undefined ? `上下文窗口 ${tokenCount.format(contextWindow!)} tokens`
          : contextWindow ? `${tokenCount.format(usedTokens)} / ${tokenCount.format(contextWindow)} tokens` : `${tokenCount.format(usedTokens)} tokens`}</strong>
        {ratio !== undefined && <span>{percentText(usedTokens! / contextWindow!)}</span>}
      </p>
      {ratio !== undefined && <div className="session-context-bar" data-level={contextLevel(usedTokens! / contextWindow!)} role="meter" aria-label="上下文用量" aria-valuemin={0}
        aria-valuemax={contextWindow} aria-valuenow={Math.min(usedTokens!, contextWindow!)}
        style={{ '--context-used': `${ratio * 100}%`, ...(mark !== undefined ? { '--context-mark': `${mark * 100}%` } : {}) } as CSSProperties}>
        {mark !== undefined && <i title="自动压缩阈值" />}
      </div>}
    </div>}
    {autoCompact === false && <p className="session-context-compact">自动压缩已关闭</p>}
    {typeof autoCompact === 'number' && <p className="session-context-compact">{usedTokens === undefined
      ? `自动压缩阈值 ${tokenCount.format(autoCompact)} tokens`
      : `距自动压缩还剩 ${tokenCount.format(Math.max(autoCompact - usedTokens, 0))} tokens`}</p>}
    {(facts.length > 0 || handover) && <section className="session-context-section" aria-labelledby={`${titleId}-age`}>
      <h3 id={`${titleId}-age`}>这个会话</h3>
      {facts.length > 0 && <dl className="session-context-totals">
        {facts.map(({ name, value }) => <div key={name} className="session-context-wide"><dt>{name}</dt><dd>{value}</dd></div>)}
      </dl>}
      {handover && !handover.now?.step && <div className="session-handover-foot">{([['交接给新会话', handover.start], ['自己写说明', () => handover.write(true)]] as const).map(([label, run]) =>
        <button key={label} type="button" className="session-plain session-handover-button" onClick={() => { close?.(); run(); }}>{label}</button>)}</div>}
    </section>}
    {categories && <Categories rows={categories} contextWindow={contextWindow} titleId={`${titleId}-categories`} />}
    {totals && <section className="session-context-section" aria-labelledby={`${titleId}-totals`}>
      <h3 id={`${titleId}-totals`}>{harness === 'claude' ? '本会话累计（含子 Agent）' : '本会话累计'}</h3>
      <dl className="session-context-totals">
        <div><dt>输入</dt><dd>{tokenCount.format(totals.input)}</dd></div>
        <div><dt>输出</dt><dd>{tokenCount.format(totals.output)}</dd></div>
        <div><dt>缓存读</dt><dd>{tokenCount.format(totals.cacheRead)}</dd></div>
        <div><dt>缓存写</dt><dd>{tokenCount.format(totals.cacheWrite)}</dd></div>
        {cached > 0 && <div className="session-context-wide"><dt>缓存命中率</dt><dd>{share.format(totals.cacheRead / prompted)}</dd></div>}
        {totals.cost !== undefined && totals.cost > 0 &&
          <div className="session-context-wide"><dt>估算费用（按标价）</dt><dd>{dollars.format(totals.cost)}</dd></div>}
      </dl>
    </section>}
    <p className="session-context-note">按最近一次回复统计；草稿、附件和记忆发送后才计入。</p>
  </>;
}
