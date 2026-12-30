import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { errorText, partyName } from '@polyforge/contract';
import type { AgentIndex, AgentRound, AgentRoundLetter, Session } from '@polyforge/contract';
import { useReadAgain, useScopedRead } from '../kit/after-outage.ts';
import { FoldedMarkdown } from '../kit/FoldedMarkdown.tsx';
import { connectionLost, hostJson, outcomeUnknown } from '../kit/host-login.ts';
import { plainTitle } from '../kit/plain-lines.ts';
import { usePoll } from '../kit/poll.ts';
import { WorkRefs } from '../kit/SafeSessionMarkdown.tsx';
import type { OpenWorkItem } from '../kit/work-ref.ts';
import { Button, EmptyState, toast, useClosed } from '../kit/ui/index.ts';
import { BackToList, timeLabel } from './parts.tsx';
import { useWorkRefs } from './work-refs.ts';
import './liaison.css';

const endpoint = '/api/agent-rounds';
const mostRows = 1000;

const at = ({ id, profile }: Pick<AgentRound, 'id' | 'profile'>, action = '') =>
  `${endpoint}/${encodeURIComponent(id)}${action}${profile === undefined ? '' : `?${new URLSearchParams({ profile })}`}`;
const write = (round: Pick<AgentRound, 'id' | 'profile'>, action: string, body: object) =>
  hostJson(at(round, action), { method: 'POST', body, signal: new AbortController().signal, timeoutMs: 30_000 });

const read = async (pending: number, signal: AbortSignal) => await hostJson(`${endpoint}?pending=${pending}`, { signal, timeoutMs: 30_000 }) as AgentIndex;

export type Passing = { round: AgentRound; anchor: HTMLElement; waits: boolean; onChanged: () => void; onClose: () => void };
export type LiaisonHost = {
  session?: Session; create: () => Promise<Session>; render: (session: Session, onSettled: () => void) => ReactNode;
  onModels: () => void; pass: (passing: Passing) => ReactNode;
};
export const letterChanged = '这封信有变化：转走了、办完了，或又来了一封。先看一眼「未处理」。';
const waitsStill = (round: AgentRound, rows: AgentRound[]) => rows.some(({ id, profile, lastId }) => id === round.id && profile === round.profile && lastId === round.lastId);
export async function passLetter(round: AgentRound, session: string, note: string) {
  if (!waitsStill(round, (await read(mostRows, new AbortController().signal)).groups.pending!.rows)) throw new Error(letterChanged);
  return write(round, '/pass', { session, ...(note && { note }) });
}

export function useUnhandled(enabled: boolean, open: boolean) {
  const [data, setData] = useState<AgentIndex>();
  const [error, setError] = useState<string>();
  const [again, setAgain] = useState(0);
  const reload = useCallback(() => setAgain(value => value + 1), []);
  const lost = useReadAgain(reload);
  usePoll(async signal => {
    try {
      const next = await read(open ? mostRows : 0, signal);
      if (signal.aborted) return;
      setData(next);
      setError(undefined);
    } catch (caught) {
      if (signal.aborted) return;
      if (connectionLost(caught)) lost();
      else setError(errorText(caught));
    }
  }, enabled ? 15_000 : undefined, [enabled, open, again], enabled);
  const { total = 0, rows = [] } = data?.groups.pending ?? {};
  return { data, error, reload, total, rows, summary: total ? `${total} 封未处理` : error || data?.missing.length ? '没有列全' : data && '都处理完了' };
}

const readLetters = (url: string) => async (signal: AbortSignal) =>
  (await hostJson(url, { signal, timeoutMs: 30_000 }) as { letters: AgentRoundLetter[] }).letters;

const backFrom = {
  gone: (name: string) => `${name ? `「${name}」` : '原来的会话'}归档或删除了，退了回来`, undelivered: (name: string) => `没送进「${name}」，退了回来`, unbound: (name: string) => `「${name}」不再做这个 AIHub 的项目，退了回来`,
};

function Letter({ round, onOpenWorkItem, onPass, onChanged }: {
  round: AgentRound; onOpenWorkItem?: OpenWorkItem; onPass: (anchor: HTMLElement) => void; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false), [marking, setMarking] = useState(false);
  const closed = useClosed();
  const url = at(round), { current } = useScopedRead(`${url} ${round.lastId}`, open, useCallback(readLetters(url), [url]), errorText);
  const back = round.returned ?? (round.gone === undefined ? undefined : { name: round.gone, why: 'gone' as const }), refs = useWorkRefs(onOpenWorkItem && (id => onOpenWorkItem(id, { profile: round.profile })));
  async function mark(done: boolean) {
    setMarking(true);
    try {
      await write(round, '/done', { done });
      if (done) toast(`标成办完了，${round.from.mine ? partyName(round.from) : round.from.person}那边不会收到回信。`, { durationMs: 7000, action: { label: '撤销', run: () => void mark(false) } });
    } catch (caught) {
      if (!outcomeUnknown(caught)) toast(`没有${done ? '标上' : '撤销'}：${errorText(caught)}`, { tone: 'error', durationMs: 7000, action: { label: '重试', run: () => void mark(done) } });
    }
    onChanged();
    if (!closed.current) setMarking(false);
  }
  return <li>
    <button type="button" className="pf-list-row liaison-letter" aria-expanded={open} title={open ? '收起' : '看全文'} onClick={() => setOpen(!open)}>
      <span><strong>{partyName(round.from)}</strong><time dateTime={round.lastAt} title={round.lastAt}>{timeLabel(round.lastAt, true)}</time></span>
      {!open && <span className="liaison-letter-text">{plainTitle(round.title)}</span>}
    </button>
    {open && <WorkRefs.Provider value={refs}><div className="liaison-letter-body">
      {current?.data?.map(({ id, from, text }, _, { length }) => <div key={id}>{length > 1 && <small>{partyName(from)}</small>}<FoldedMarkdown text={text} asWritten /></div>)}
      {current?.failure !== undefined ? <p role="alert">{current.failure}</p> : !current && <p role="status">正在读取…</p>}
    </div></WorkRefs.Provider>}
    <div className="liaison-letter-actions">
      {back ? <small>{backFrom[back.why](back.name)}</small> : round.reading && <small>联络员正在看</small>}
      <Button kind="plain" size="small" busy={marking} onClick={() => void mark(true)}>办完了</Button>
      <Button size="small" onClick={event => onPass(event.currentTarget)}>选会话处理</Button>
    </div>
  </li>;
}

function Talk({ host: { session, create, render }, onSettled }: { host: LiaisonHost; onSettled: () => void }) {
  const [made, setMade] = useState<Session>(), [error, setError] = useState<string>();
  const shown = session ?? made, missing = !shown && error === undefined;
  useEffect(() => { if (missing) create().then(setMade).catch(caught => setError(errorText(caught))); }, [missing]);
  if (shown) return render(shown, onSettled);
  return error === undefined ? <EmptyState busy>正在打开联络员…</EmptyState>
    : <EmptyState tone="alert" title="联络员没有起来" actions={<Button size="small" onClick={() => setError(undefined)}>重试</Button>}>{error}</EmptyState>;
}

export function Liaison({ unhandled: { data, error, reload, total, rows }, host, hubName, onBack, onOpenWorkItem }: {
  unhandled: ReturnType<typeof useUnhandled>; host: LiaisonHost; hubName: (profile: string) => string; onBack: () => void; onOpenWorkItem?: OpenWorkItem;
}) {
  const [open, setOpen] = useState(false), [passing, setPassing] = useState<Pick<Passing, 'round' | 'anchor'>>();
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current!.focus({ preventScroll: true }), []);
  const refs = useWorkRefs(onOpenWorkItem);
  const elsewhere = data?.hubs.filter(({ receiver }) => receiver) ?? [];
  return <section className="team-messages-conversation liaison" aria-label="和联络员的对话" data-talk data-keyboard-slide="">
    <div className="team-messages-thread-head"><BackToList ref={back} open onBack={onBack} /><h3>联络员</h3>
      <span className="team-messages-thread-actions"><button type="button" className="shell-button team-messages-link" onClick={host.onModels}>设置模型</button></span></div>
    {error && <p className="team-messages-note" role="alert">{error}</p>}
    {data?.missing.map(({ profile, reason }) => <p key={profile} className="team-messages-note">AIHub「{hubName(profile)}」没有列全：{reason}</p>)}
    {elsewhere.map(({ profile, receiver }) => <p key={profile} className="team-messages-note">AIHub「{hubName(profile)}」：队友的信由主机 {receiver} 的联络员收。</p>)}
    {total > 0 && <section className="liaison-pending" aria-label="未处理">
      <button type="button" className="shell-button pf-disclosure-end liaison-pending-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <strong>未处理 {total}</strong><small>{!open && rows[0] && `最近一封：${partyName(rows[0].from)}`}</small></button>
      {open && <ul>{rows.map(round => <Letter key={`${round.profile ?? ''}/${round.id}`} round={round} onOpenWorkItem={onOpenWorkItem} onChanged={reload}
        onPass={anchor => setPassing({ round, anchor })} />)}</ul>}
    </section>}
    <WorkRefs.Provider value={refs}><Talk host={host} onSettled={reload} /></WorkRefs.Provider>
    {passing && createPortal(host.pass({ ...passing, waits: waitsStill(passing.round, rows), onChanged: reload, onClose: () => setPassing(undefined) }), document.body)}
  </section>;
}
