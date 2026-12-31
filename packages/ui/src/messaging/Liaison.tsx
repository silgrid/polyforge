import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { errorText, partyName } from '@polyforge/contract';
import type { AgentIndex, AgentRound, AgentRoundLetter, Session } from '@polyforge/contract';
import { useReadAgain, useScopedRead } from '../kit/after-outage.ts';
import { FoldedMarkdown } from '../kit/FoldedMarkdown.tsx';
import { connectionLost, failedText, hostJson, outcomeUnknown } from '../kit/host-login.ts';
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

export type Passing = { round: AgentRound; anchor: HTMLElement; changed?: string; onChanged: () => void; onClose: () => void };
export type LiaisonHost = {
  sessions: Session[]; create: () => Promise<Session>; render: (session: Session, onSettled: () => void) => ReactNode;
  restart: ReactNode; onEdit: () => void; pass: (passing: Passing) => ReactNode;
};
function changedSince(round: AgentRound, { rows, data }: Pick<ReturnType<typeof useUnhandled>, 'rows' | 'data'>): string | undefined {
  const now = rows.find(({ id, profile }) => id === round.id && profile === round.profile);
  if (now) return now.lastId === round.lastId ? undefined : '又来了一封新信，先看一眼再处理。';
  return data?.missing.some(({ profile }) => profile === round.profile) ? undefined : '这封信已经转走了，或者办完了。';
}
export const passLetter = (round: AgentRound, session: string, note: string) =>
  write(round, '/pass', { session, lastId: round.lastId, ...(note && { note }) });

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
  gone: (name: string) => `${name}归档或删除了，退了回来`, undelivered: (name: string) => `没送进${name}，退了回来`, unbound: (name: string) => `${name}不再做这个 AIHub 的项目，退了回来`,
};

const notesOn = ({ returned, gone, undone, reading }: AgentRound) => {
  const back = returned ?? (gone === undefined ? undefined : { name: gone, why: 'gone' as const });
  const notes = [back && backFrom[back.why](back.name ? `「${back.name}」` : '原来的会话'), undone && '你撤销的，联络员不再动'].filter(Boolean);
  return notes.length ? notes.join(' · ') : reading && '联络员正在看';
};

function Letter({ round, settled, onOpenWorkItem, onPass, onChanged }: {
  round: AgentRound; settled?: boolean; onOpenWorkItem?: OpenWorkItem; onPass?: (anchor: HTMLElement) => void; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false), [marking, setMarking] = useState(false);
  const closed = useClosed();
  const url = at(round), { current } = useScopedRead(`${url} ${round.lastId}`, open, useCallback(readLetters(url), [url]), errorText);
  const note = notesOn(round), refs = useWorkRefs(onOpenWorkItem && (id => onOpenWorkItem(id, { profile: round.profile })));
  async function mark(done: boolean) {
    setMarking(true);
    try {
      await write(round, '/done', { done, ...((done || settled) && { lastId: round.lastId }) });
      if (done) toast(`标成办完了，${round.from.mine ? partyName(round.from) : round.from.person}那边不会收到回信。`, { durationMs: 7000, action: { label: '撤销', run: () => void mark(false) } });
    } catch (caught) {
      if (!done || !outcomeUnknown(caught)) toast(failedText(`没有${done ? '标上' : '撤销'}`, caught), {
        tone: 'error', durationMs: done || settled ? 7000 : 60_000, action: settled ? undefined : { label: '重试', run: () => void mark(done) },
      });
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
      {note && <small>{note}</small>}
      {settled ? <Button size="small" busy={marking} onClick={() => void mark(false)}>撤销</Button> : <>
        <Button kind="plain" size="small" busy={marking} onClick={() => void mark(true)}>办完了</Button>
        <Button size="small" onClick={event => onPass?.(event.currentTarget)}>选会话处理</Button>
      </>}
    </div>
  </li>;
}

function LetterList({ label, title, note, tone, open, onOpen, children }: {
  label: string; title: string; note?: string; tone?: 'quiet'; open: boolean; onOpen: (open: boolean) => void; children: ReactNode;
}) {
  return <section className="liaison-pending" aria-label={label} data-tone={tone}>
    <button type="button" className="shell-button pf-disclosure-end liaison-pending-head" aria-expanded={open} onClick={() => onOpen(!open)}>
      <strong>{title}</strong><small>{note}</small></button>
    {open && <ul>{children}</ul>}
  </section>;
}

function Talk({ host: { sessions, create, render }, onSettled }: { host: LiaisonHost; onSettled: () => void }) {
  const [made, setMade] = useState<Session>(), [error, setError] = useState<string>();
  const shown = sessions.find(({ onDuty }) => onDuty) ?? made, listed = sessions.some(({ id }) => id === made?.id), missing = !shown && error === undefined;
  useEffect(() => { if (missing) create().then(setMade).catch(caught => setError(errorText(caught))); }, [missing]);
  useEffect(() => { if (listed) setMade(undefined); }, [listed]);
  if (shown) return render(shown, onSettled);
  return error === undefined ? <EmptyState busy>正在打开联络员…</EmptyState>
    : <EmptyState tone="alert" title="联络员没有起来" actions={<Button size="small" onClick={() => setError(undefined)}>重试</Button>}>{error}</EmptyState>;
}

export function Liaison({ unhandled: { data, error, reload, total, rows }, host, hubName, onBack, onOpenWorkItem }: {
  unhandled: ReturnType<typeof useUnhandled>; host: LiaisonHost; hubName: (profile: string) => string; onBack: () => void; onOpenWorkItem?: OpenWorkItem;
}) {
  const [open, setOpen] = useState(false), [settledOpen, setSettledOpen] = useState(false), [passing, setPassing] = useState<Pick<Passing, 'round' | 'anchor'>>();
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current!.focus({ preventScroll: true }), []);
  const refs = useWorkRefs(onOpenWorkItem);
  const settled = data?.settled ?? [];
  const keyOf = ({ profile = '', id }: AgentRound) => `${profile}/${id}`;
  const elsewhere = data?.hubs.filter(({ receiver }) => receiver) ?? [];
  return <section className="team-messages-conversation liaison" aria-label="和联络员的对话" data-talk data-keyboard-slide="">
    <div className="team-messages-thread-head"><BackToList ref={back} open onBack={onBack} /><h3>联络员</h3>
      <span className="team-messages-thread-actions"><button type="button" className="shell-button team-messages-link" onClick={host.onEdit}>编辑</button></span></div>
    {host.restart}
    {error && <p className="team-messages-note" role="alert">{error}</p>}
    {data?.missing.map(({ profile, reason }) => <p key={profile} className="team-messages-note">AIHub「{hubName(profile)}」没有列全：{reason}</p>)}
    {elsewhere.map(({ profile, receiver }) => <p key={profile} className="team-messages-note">AIHub「{hubName(profile)}」：队友的信由主机 {receiver} 的联络员收。</p>)}
    {total > 0 && <LetterList label="未处理" title={`未处理 ${total}`} note={!open && rows[0] ? `最近一封：${partyName(rows[0].from)}` : undefined} open={open} onOpen={setOpen}>
      {rows.map(round => <Letter key={keyOf(round)} round={round} onOpenWorkItem={onOpenWorkItem} onChanged={reload} onPass={anchor => setPassing({ round, anchor })} />)}
    </LetterList>}
    {settled.length > 0 && <LetterList label="它替你了结的" title={`它替你了结的 ${settled.length} 封`} note="只是告知，已标办完了" tone="quiet" open={settledOpen} onOpen={setSettledOpen}>
      {settled.map(round => <Letter key={keyOf(round)} round={round} settled onOpenWorkItem={onOpenWorkItem} onChanged={() => {
        setOpen(true);
        reload();
      }} />)}
    </LetterList>}
    <WorkRefs.Provider value={refs}><Talk host={host} onSettled={reload} /></WorkRefs.Provider>
    {passing && createPortal(host.pass({ ...passing, changed: changedSince(passing.round, { rows, data }), onChanged: reload, onClose: () => setPassing(undefined) }), document.body)}
  </section>;
}
