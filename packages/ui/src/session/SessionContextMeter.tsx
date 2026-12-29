import { useId } from 'react';
import type { CSSProperties } from 'react';
import type { ContextUsage } from '@polyforge/contract';
import type { Session } from '@polyforge/contract';
import { ContextUsageDetail } from './ContextUsageDetail.tsx';
import { contextLevel } from './context-level.ts';
import type { Handover } from './Handover.tsx';
import { SessionPopover } from './SessionPopover.tsx';

const tokenCount = new Intl.NumberFormat('zh-CN');
const usagePercent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });

function contextMeter(usage?: ContextUsage) {
  const { usedTokens, contextWindow } = usage ?? {};
  if (usedTokens === undefined && contextWindow === undefined) {
    return { ratio: 0, percent: '—', tokens: '用量未报告', hint: '主机未报告上下文用量或上限', level: undefined, unknown: true };
  }
  const ratio = usedTokens !== undefined && contextWindow ? usedTokens / contextWindow : undefined;
  const percent = ratio === undefined ? '—' : ratio > 0 && ratio < .0001 ? '<0.01%' : usagePercent.format(ratio);
  const tokens = `${usedTokens === undefined ? '—' : tokenCount.format(usedTokens)} / ${contextWindow ? tokenCount.format(contextWindow) : '—'}`;
  return { ratio: Math.min(ratio ?? 0, 1), percent, tokens, hint: `上下文用量，${percent}，${tokens} tokens`, level: contextLevel(ratio), unknown: false };
}

export function ContextMeter({ usage, harness, showUnknown = false, age, handover }: {
  usage?: ContextUsage; harness: Session['harness']; showUnknown?: boolean; age?: Session['age']; handover?: Handover;
}) {
  const meter = contextMeter(usage);
  const titleId = useId();
  return <SessionPopover label={meter.hint} buttonClassName="session-chip session-context-meter" popoverClassName="session-context-detail" maxWidth={360} maxHeight={560}
    buttonProps={{ title: `${meter.hint} · 查看详情`, 'aria-haspopup': 'dialog', 'data-level': meter.level, 'data-unknown': showUnknown && meter.unknown ? '' : undefined }}
    buttonContent={<>
      <span className="session-context-ring" style={{ '--context-used': `${meter.ratio * 100}%` } as CSSProperties} aria-hidden="true" />
      <span><strong>{meter.percent}</strong><small>{meter.tokens}</small></span>
    </>}>
    {({ close, focusToggle }) => <div role="dialog" aria-labelledby={titleId}>
      <ContextUsageDetail usage={usage} harness={harness} titleId={titleId} age={age} handover={handover} close={() => { close(); focusToggle(); }} /></div>}
  </SessionPopover>;
}
