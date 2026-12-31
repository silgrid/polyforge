import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { cardStatuses, isRunID, runnerName, type CardRow } from '@polyforge/contract';
import { clockMinute } from '@polyforge/ui/kit/browser';
import type { WorkLabels } from './ButlerAsk.tsx';
import type { WaitingLine } from './cards.ts';

const isTask = (row: CardRow) => row.wi === undefined;
export const hubName = (name: string, hub?: string) => hub ? `${name} · ${hub}` : name;
export const cardRef = (row: CardRow & { hub?: string }) => hubName(isTask(row) ? row.taskId ?? row.key : row.slug ?? row.wi!, row.hub);
export const cardTitle = (row: CardRow) => isTask(row)
  ? (row.goal ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? '' : row.goal ?? '';
export const runnerOf = ({ wi, slug }: CardRow) => isRunID(wi) && slug?.includes(' · ') ? `「${slug.split(' · ')[0]}」的${runnerName(wi)}` : runnerName(wi);
export const hasConversation = (row: CardRow) => !isTask(row) && row.group !== 'queue';

export function moveInRow(event: ReactKeyboardEvent<HTMLElement>) {
  const move = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!move || !(event.target instanceof HTMLButtonElement)) return;
  const row = [...event.currentTarget.querySelectorAll('button')];
  const next = row[row.indexOf(event.target) + move];
  if (next) { event.preventDefault(); next.focus(); }
}

export function CardGroup({ value, label, lines, labels, pressed, expanded, onOpen }: {
  value: string; label: string; lines: readonly WaitingLine[]; labels: WorkLabels;
  pressed?: string;
  expanded?: string;
  onOpen: (line: WaitingLine) => void;
}) {
  if (!lines.length) return null;
  return <section className="run-group" data-group={value} aria-label={label}>
    <h3 className="run-group-head">{label}（{lines.length}）</h3>
    <ul className="run-strip" onKeyDown={moveInRow}>{lines.map(line => {
      if (line.kind === 'ask') return <li key={line.key}>
        <button type="button" className="run-card" aria-label={`票管家提问 ${line.item.title}`} onClick={() => onOpen(line)}>
          <b title={hubName(line.row.project, line.row.hub)}>{hubName(line.row.project, line.row.hub)}</b>
          <span className="run-card-title">{line.item.title}</span>
          <span className="run-card-meta">{labels.workStatus({ value: 'awaiting_answer' })}<small>提问</small></span>
        </button></li>;
      const { row } = line;
      const ref = isTask(row) ? hubName('任务', row.hub) : cardRef(row), title = cardTitle(row);
      const { quota } = row, tail = quota ? `${quota.step === 'butler' ? runnerName(row.wi) : labels.stepLabel(quota.step)}在等额度，预计 ${clockMinute(quota.until)} 恢复`
        : row.reason ?? (row.step && labels.stepLabel(row.step));
      const talks = hasConversation(row);
      return <li key={line.key}>
        <button type="button" className="run-card" data-card={line.key}
          aria-label={[`${isTask(row) ? `任务 ${cardRef(row)}` : ref} ${title}`.trim(),
            cardStatuses.find(item => item.value === row.status)?.label.replace(runnerName(), runnerName(row.wi)), tail].filter(Boolean).join('，')}
          {...(talks ? pressed === undefined ? {} : { 'aria-pressed': line.key === pressed } : { 'aria-haspopup': 'dialog', 'aria-expanded': line.key === expanded })}
          onClick={() => onOpen(line)}>
          <b title={ref}>{ref}</b>
          <span className="run-card-title" title={title}>{title}</span>
          <span className="run-card-meta" data-quota={quota ? '' : undefined}>
            {labels.workStatus({ value: row.status, wi: row.wi })}
            {tail && <small title={tail}>{tail}</small>}
          </span>
        </button></li>;
    })}</ul>
  </section>;
}
