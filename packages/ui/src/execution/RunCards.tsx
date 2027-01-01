import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { cardStatuses, isRunID, runnerName, type CardRow } from '@polyforge/contract';
import { clockMinute } from '@polyforge/ui/kit/browser';
import type { WorkLabels } from './ButlerAsk.tsx';
import type { WaitingLine } from './cards.ts';

const isTask = (row: CardRow) => row.wi === undefined;
const builtinWorkflowNames: Record<string, string> = {
  develop: '开发',
  integrate: '集成',
  release: '发布',
  epic: 'Epic',
};
export const workflowDisplayName = (workflow?: string) => workflow ? builtinWorkflowNames[workflow] ?? workflow : undefined;
export const cardWorkflow = (row: CardRow) => row.workflow ?? (isRunID(row.wi) && row.slug?.includes(' · ') ? row.slug.split(' · ')[0] : undefined);
export const cardWorkflowName = (row: CardRow) => workflowDisplayName(cardWorkflow(row));
export const hubName = (name: string, hub?: string) => hub ? `${name} · ${hub}` : name;
export const cardRef = (row: CardRow & { hub?: string }) => hubName(isTask(row) ? row.taskId ?? row.key : row.slug ?? row.wi!, row.hub);
export const cardTitle = (row: CardRow) => isTask(row)
  ? (row.goal ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? '' : row.goal ?? '';
export const runnerOf = (row: CardRow) => {
  const name = isRunID(row.wi) ? cardWorkflowName(row) : undefined;
  return name ? `「${name}」的${runnerName(row.wi)}` : runnerName(row.wi);
};
export const hasConversation = (row: CardRow) => !isTask(row) && row.group !== 'queue';

type StarterLookup = (id: string) => { title: string; open: () => void } | undefined;
type CardBody = { kind: 'reason'; text: string; quota?: true } | { kind: 'progress'; text: string; ratio?: number };

function cardBody(row: CardRow, labels: WorkLabels, askReason?: string): CardBody | undefined {
  if (row.quota) {
    const who = row.quota.step === 'butler' ? runnerName(row.wi) : labels.stepLabel(row.quota.step);
    return { kind: 'reason', text: `${who}在等额度，预计 ${clockMinute(row.quota.until)} 恢复`, quota: true };
  }
  const reason = row.reason ?? askReason;
  if (reason) return { kind: 'reason', text: reason };
  if (isTask(row)) return undefined;
  if (row.step) {
    const stepName = labels.stepLabel(row.step);
    if (row.stepIndex !== undefined && row.stepCount && row.stepCount > 0) {
      return {
        kind: 'progress',
        text: `第 ${row.stepIndex} / ${row.stepCount} 步 · ${stepName}`,
        ratio: Math.min(1, Math.max(0, row.stepIndex / row.stepCount)),
      };
    }
    return { kind: 'progress', text: stepName };
  }
  return row.group === 'running' ? { kind: 'progress', text: '准备中' } : undefined;
}

function cardSub(row: CardRow & { hub?: string }, starter?: StarterLookup): string {
  const title = cardTitle(row);
  if (isTask(row)) return title;
  if (isRunID(row.wi)) {
    const who = row.openerName ?? (row.opener ? starter?.(row.opener)?.title : undefined);
    if (who && title && who !== title) return `${who} · ${title}`;
    return who || title || row.wi!;
  }
  return [cardRef(row), title].filter(Boolean).join(' ');
}

export function moveInRow(event: ReactKeyboardEvent<HTMLElement>) {
  const move = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!move || !(event.target instanceof HTMLButtonElement)) return;
  const row = [...event.currentTarget.querySelectorAll('button')];
  const next = row[row.indexOf(event.target) + move];
  if (next) {
    event.preventDefault();
    next.focus();
  }
}

export function CardGroup({ value, label, lines, labels, pressed, expanded, starter, onOpen }: {
  value: string; label: string; lines: readonly WaitingLine[]; labels: WorkLabels;
  pressed?: string;
  expanded?: string;
  starter?: StarterLookup;
  onOpen: (line: WaitingLine) => void;
}) {
  if (!lines.length) return null;
  return <section className="run-group" data-group={value} aria-label={label}>
    <h3 className="run-group-head">{label}（{lines.length}）</h3>
    <ul className="run-strip" onKeyDown={moveInRow}>{lines.map(line => {
      if (line.kind === 'ask') {
        const place = hubName(line.row.project, line.row.hub);
        return <li key={line.key}>
          <button type="button" className="run-card" aria-label={`启动智能体提问 ${line.item.title}`} onClick={() => onOpen(line)}>
            <span className="run-card-head">
              <b className="run-card-name" title={place}>{place}</b>
              {labels.workStatus({ value: 'awaiting_answer' })}
            </span>
            <small className="run-card-reason" title={line.item.title}>{line.item.title}</small>
            <span className="run-card-sub">启动智能体提问</span>
          </button></li>;
      }
      const { row } = line;
      const head = isTask(row) ? hubName('任务', row.hub) : cardWorkflowName(row) ?? cardRef(row);
      const body = cardBody(row, labels, line.askReason);
      const sub = cardSub(row, starter);
      const statusText = cardStatuses.find(item => item.value === row.status)?.label;
      const spoken = [isTask(row) ? `任务 ${cardRef(row)}` : head, statusText, body?.text, sub].filter(Boolean).join('，');
      const talks = hasConversation(row);
      return <li key={line.key}>
        <button type="button" className="run-card" data-card={line.key} aria-label={spoken}
          {...(talks ? pressed === undefined ? {} : { 'aria-pressed': line.key === pressed } : { 'aria-haspopup': 'dialog', 'aria-expanded': line.key === expanded })}
          onClick={() => onOpen(line)}>
          <span className="run-card-head">
            <b className="run-card-name" title={head}>{head}</b>
            {labels.workStatus({ value: row.status, wi: row.wi })}
          </span>
          {body && (body.kind === 'reason'
            ? <small className="run-card-reason" data-quota={body.quota ? '' : undefined} title={body.text}>{body.text}</small>
            : <span className="run-card-progress">
                <small title={body.text}>{body.text}</small>
                {body.ratio !== undefined && <span className="run-card-bar" aria-hidden="true"><i style={{ width: `${body.ratio * 100}%` }} /></span>}
              </span>)}
          {sub && <span className="run-card-sub" title={sub}>{sub}</span>}
        </button></li>;
    })}</ul>
  </section>;
}
