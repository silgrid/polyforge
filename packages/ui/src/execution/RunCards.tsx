import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { cardStatuses, type CardRow } from '@polyforge/contract';
import type { WorkLabels } from './ButlerAsk.tsx';
import type { WaitingLine } from './cards.ts';

/** A task's card has no ticket; its goal is its whole prompt, whose first line names it. */
const isTask = (row: CardRow) => row.wi === undefined;
export const cardRef = (row: CardRow) => isTask(row) ? row.taskId ?? row.key : row.slug ?? row.wi!;
export const cardTitle = (row: CardRow) => isTask(row)
  ? (row.goal ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? '' : row.goal ?? '';
/** A ticket that has run on this host has its butler's conversation; one that has not, and a task, open their detail. */
export const hasConversation = (row: CardRow) =>
  !isTask(row) && (row.group === 'waiting' || row.group === 'running') && row.status !== 'awaiting_analysis' && row.retry !== 'submit';

/** ← and → move between the buttons of one row. */
export function moveInRow(event: ReactKeyboardEvent<HTMLElement>) {
  const move = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!move || !(event.target instanceof HTMLButtonElement)) return;
  const row = [...event.currentTarget.querySelectorAll('button')];
  const next = row[row.indexOf(event.target) + move];
  if (next) { event.preventDefault(); next.focus(); }
}

/** One group of cards in a row that scrolls sideways (a phone: a grid); a group without cards shows nothing. */
export function CardGroup({ value, label, lines, labels, pressed, expanded, onOpen }: {
  value: string; label: string; lines: readonly WaitingLine[]; labels: WorkLabels;
  /** The card whose conversation stands under the cards; absent on a phone, where it is a page of its own. */
  pressed?: string;
  /** The card whose detail is open beside the panel. */
  expanded?: string;
  onOpen: (line: WaitingLine) => void;
}) {
  if (!lines.length) return null;
  return <section className="run-group" data-group={value} aria-label={label}>
    <h3 className="run-group-head">{label}（{lines.length}）</h3>
    <ul className="run-strip" onKeyDown={moveInRow}>{lines.map(line => {
      if (line.kind === 'ask') return <li key={line.key}>
        <button type="button" className="run-card" aria-label={`票管家提问 ${line.item.title}`} onClick={() => onOpen(line)}>
          <b title={line.row.project}>{line.row.project}</b>
          <span className="run-card-title">{line.item.title}</span>
          <span className="run-card-meta">{labels.workStatus({ value: 'awaiting_answer' })}<small>提问</small></span>
        </button></li>;
      const { row } = line;
      const ref = isTask(row) ? '任务' : cardRef(row), title = cardTitle(row);
      const status = row.waiting === 'waiting' ? '排队中，等空位' : row.waiting === 'taking' ? '正在开跑' : undefined;
      const tail = row.reason ?? (row.step && labels.stepLabel(row.step));
      const talks = hasConversation(row);
      return <li key={line.key}>
        <button type="button" className="run-card" data-card={line.key}
          aria-label={[`${isTask(row) ? `任务 ${cardRef(row)}` : ref} ${title}`.trim(),
            status ?? cardStatuses.find(item => item.value === row.status)?.label, tail].filter(Boolean).join('，')}
          {...(talks ? pressed === undefined ? {} : { 'aria-pressed': line.key === pressed } : { 'aria-haspopup': 'dialog', 'aria-expanded': line.key === expanded })}
          onClick={() => onOpen(line)}>
          <b title={ref}>{ref}</b>
          <span className="run-card-title" title={title}>{title}</span>
          <span className="run-card-meta">
            {status ? <span className="work-status" data-status={row.status}>{status}</span> : labels.workStatus({ value: row.status })}
            {tail && <small title={tail}>{tail}</small>}
          </span>
        </button></li>;
    })}</ul>
  </section>;
}
