import { useEffect, useRef, useState, type ReactNode } from 'react';
import { missingWorkflowReason, queueSections, startable, type CardRow, type CardsTruncated } from '@polyforge/contract';
import { Button, toast } from '@polyforge/ui/kit/components';
import type { WorkLabels } from './ButlerAsk.tsx';
import { unreadIn, type CardsRead, type OpenTicketChat } from './cards.ts';
import { closeCard, submitCard, toastClosed } from './PrepReady.tsx';
import { cardRef, cardTitle } from './RunCards.tsx';
import './queue-tab.css';

const priorities = { urgent: '紧急', high: '高', low: '低' };
const verdicts = { pass: '审查通过', revise: '审查：改后通过', reject: '审查：退回', waived: '免审查' };
const tones: Partial<Record<keyof typeof verdicts, string>> = { pass: 'blue', reject: 'amber' };
type Sent = { busy?: true; error?: string; status?: string };

function lineNotes({ reason, waiting, waitingFor = [] }: CardRow, error = ''): string[] {
  const why = reason ? !error.includes(reason) && reason : waiting === 'taking' ? '正在开跑' : waiting === 'waiting' && '等空位';
  const blockers = waitingFor.filter(slug => !`${reason} ${error}`.includes(slug));
  return [...(why ? [why] : []), ...(blockers.length ? [`等 ${blockers.join('、')} 完成`] : [])];
}

function placesFrom(key: string) {
  const cards = [...document.querySelectorAll<HTMLElement>('.queue-card-open')], at = cards.findIndex(card => card.dataset.card === key);
  const open = (card = '') => `.queue-card-open[data-card="${CSS.escape(card)}"]`;
  return [open(key), open(cards[at + 1]?.dataset.card), `.queue-section[aria-label="${cards[at]?.closest('.queue-section')?.ariaLabel}"] h3`,
    '.run-panel-title'];
}

export function QueueTab({ open, rows, truncated, shows, filtered, labels, expanded, reload, onOpen, onChat, onStarted }: {
  open: boolean; rows: readonly CardRow[]; truncated: readonly CardsTruncated[];
  shows: (profile: string, project: string) => boolean; filtered: boolean;
  labels: WorkLabels;
  expanded?: string;
  reload: CardsRead['reload']; onOpen: (row: CardRow) => void; onChat?: OpenTicketChat; onStarted: (wi: string) => void;
}) {
  const [sent, setSent] = useState<Record<string, Sent | undefined>>({});
  const busy = useRef(new Set<string>());
  const settled = useRef<ReturnType<typeof placesFrom>>(undefined);
  useEffect(() => {
    const places = settled.current;
    settled.current = undefined;
    if (document.activeElement === document.body) places?.map(place => document.querySelector<HTMLElement>(place)).find(Boolean)?.focus({ preventScroll: true });
  }, [sent]);
  useEffect(() => setSent(current => Object.fromEntries(Object.entries(current).filter(([key, value]) => !value?.error
    || (open && (!value.status || value.status === rows.find(row => row.key === key)?.status))))), [open, rows]);
  async function decide(row: CardRow, write: (row: CardRow, done: Parameters<typeof submitCard>[1]) => ReturnType<typeof submitCard>) {
    const { key } = row, tell = (value?: Sent) => setSent(current => ({ ...current, [key]: value }));
    if (busy.current.has(key)) return;
    busy.current.add(key);
    tell({ busy: true });
    const places = placesFrom(key), failure = await write(row, onStarted), error = failure?.error;
    if (!error) { await reload(); settled.current = places; }
    busy.current.delete(key);
    tell(error ? { error } : undefined);
    if (!error) return;
    const read = await reload(), now = read?.rows.find(item => item.key === key);
    if (read && (now?.group !== 'queue' || (failure.close && now.status === 'queued'))) {
      settled.current = places;
      tell();
      if (!now && failure.close === 'unknown' && !unreadIn(read.failures, row)) toastClosed(cardRef(row));
      else if (!now || failure.close) toast(`${cardRef(row)} ${error}`, { tone: 'error' });
      return;
    }
    const status = now?.status ?? row.status;
    setSent(current => current[key]?.error === error ? { ...current, [key]: { error, status } } : current);
  }
  function card(row: CardRow, index: number) {
    const { key, wi, slug, status, brief, noWorkflow } = row;
    const ref = cardRef(row), title = cardTitle(row), state = sent[key];
    const confirm = status === 'awaiting_analysis', draft = status === 'draft', queued = status === 'queued', check = status === 'awaiting_check';
    const missing = row.reason === missingWorkflowReason;
    const talkLabel = draft ? '开聊' : confirm ? '再聊聊' : '去会话改';
    const chatTarget = {
      wi: wi ?? '',
      slug: slug ?? '',
      profile: row.profile,
      project: row.project,
      workspace: row.workspace,
      ...(missing ? { reason: row.reason } : {}),
    };
    const talk = onChat && wi && slug && (draft || confirm || missing) && (
      <Button size="small" aria-label={`${talkLabel} ${ref}`} onClick={() => onChat(chatTarget)}>{talkLabel}</Button>
    );
    const [label, doing] = check ? ['核对通过，关工单', '正在关工单…'] : confirm ? ['确认并开跑', '正在提交…'] : status === 'ready' ? ['开跑', '正在提交…'] : ['重试', '正在重试…'];
    const run = (confirm ? !noWorkflow && !row.reason : check || status === 'start_failed' || startable(status, row.reason)) && <Button kind={confirm || check ? 'primary' : 'secondary'} size="small" aria-label={`${label} ${ref}`}
      aria-disabled={state?.busy} onClick={() => void decide(row, check ? closeCard : submitCard)}>{state?.busy ? doing : label}</Button>;
    const priority = priorities[row.priority as keyof typeof priorities];
    const error = queued ? undefined : state?.error;
    return <li key={key} className="queue-card" data-status={status}>
      <div className="queue-card-head">
        <div className="queue-card-ref">
          {draft && <span className="queue-card-no" aria-hidden="true">{index + 1}</span>}
          <b title={ref}>{ref}</b>
          {!draft && !confirm && !check && labels.workStatus({ value: status })}
          {confirm && row.verdict && <span className="pf-tag" data-tone={tones[row.verdict]}>{verdicts[row.verdict]}</span>}
          {priority && <span className="pf-tag" data-tone={row.priority === 'low' ? undefined : 'amber'}>优先级 {priority}</span>}
          {row.butlerMade && <span className="pf-tag">自动建</span>}
        </div>
        {(talk || run) && <div className="queue-card-acts">{talk}{run}</div>}
      </div>
      <button type="button" className="queue-card-open" data-card={key} title={title} aria-label={`${ref} ${title}`.trim()}
        {...(queued && { 'aria-haspopup': 'dialog', 'aria-expanded': key === expanded })} onClick={() => onOpen(row)}>
        <span className="run-card-title">{title || ref}</span></button>
      {brief && <dl>{([['做什么', brief.what], ['为什么', brief.why], ['做完后', brief.after]] as const).map(([name, words]) =>
        <div key={name}><dt>{name}</dt><dd>{words}</dd></div>)}</dl>}
      {!draft && !confirm && lineNotes(row, error).map(note => <p key={note}>{note}</p>)}
      {draft && row.reason && <p>{row.reason}</p>}
      {noWorkflow && confirm && <p>没有工作流，不能开跑：要先在会话里审查一次。</p>}
      {confirm && row.reason && <p>{row.reason}</p>}
      {confirm && row.approval && !noWorkflow && !row.reason && <p>这张工单是 AI 建的，点「确认并开跑」也表示你同意做这件事。</p>}
      {error && <p className="run-error" role="alert">{error}</p>}
    </li>;
  }
  return <>{queueSections.map(({ value, label, statuses }) => {
    const own = (status: CardRow['status']) => (statuses as readonly CardRow['status'][]).includes(status);
    const list = rows.filter(row => own(row.status) && shows(row.profile, row.project));
    const cut = truncated.filter(item => own(item.status) && shows(item.profile, item.project));
    return list.length > 0 && <section key={value} className="queue-section" aria-label={label}>
      <h3 className="run-group-head" tabIndex={-1}>{label}（{list.length}）</h3>
      {cut.map((item): ReactNode => <p key={`${item.profile}/${item.project}`} className="queue-cut">
        {filtered ? '' : `${item.project} `}{item.status === 'ready' ? '就绪的' : ''}只列了最新 200 张，其余在工单页</p>)}
      <ul className="queue-cards">{list.map(card)}</ul>
    </section>;
  })}</>;
}
