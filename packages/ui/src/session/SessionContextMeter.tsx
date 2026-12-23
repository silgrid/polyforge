import { useId, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import type { ContextUsage } from '@polyforge/contract';
import type { Session } from '@polyforge/contract';
import { ContextUsageDetail } from './ContextUsageDetail.tsx';
import { contextLevel } from './context-level.ts';

const tokenCount = new Intl.NumberFormat('zh-CN');
const usagePercent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });

/** The composer's context meter: percent of the window, and used / window tokens; unknown parts read —. */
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

/** The usage ring; it opens the usage detail. `showUnknown` lets embedded sessions spell out an unreported usage. */
export function ContextMeter({ usage, harness, showUnknown = false }: {
  usage?: ContextUsage; harness: Session['harness']; showUnknown?: boolean;
}) {
  const meter = contextMeter(usage);
  const detailId = useId();
  const detail = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // Esc closes the detail; it must not reach the composer, where Esc stops a running turn. The popover state is
  // read from the element: its toggle event, and so `open`, can arrive after a quick Esc.
  const keepEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && detail.current?.matches(':popover-open')) event.stopPropagation();
  };
  return <>
    <button type="button" className="session-chip session-context-meter" data-level={meter.level} data-unknown={showUnknown && meter.unknown ? '' : undefined}
      aria-label={meter.hint} title={`${meter.hint} · 查看详情`}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={detailId} popoverTarget={detailId} onKeyDown={keepEscape}>
      <span className="session-context-ring" style={{ '--context-used': `${meter.ratio * 100}%` } as CSSProperties} aria-hidden="true" />
      <span><strong>{meter.percent}</strong><small>{meter.tokens}</small></span>
    </button>
    <div ref={detail} id={detailId} className="session-context-detail" popover="auto" role="dialog" aria-labelledby={`${detailId}-title`}
      onToggle={event => setOpen(event.newState === 'open')} onKeyDown={keepEscape}>
      <ContextUsageDetail usage={usage} harness={harness} titleId={`${detailId}-title`} />
    </div>
  </>;
}
