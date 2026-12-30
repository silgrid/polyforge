import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { AgentIndex, AgentRound, AgentRoundLetter } from '@polyforge/contract';
import { useReadAgain, useScopedRead } from '../kit/after-outage.ts';
import { partyName } from '../kit/agent-party.ts';
import { FoldedMarkdown } from '../kit/FoldedMarkdown.tsx';
import { connectionLost, hostJson } from '../kit/host-login.ts';
import { plainTitle } from '../kit/plain-lines.ts';
import { usePoll } from '../kit/poll.ts';
import { WorkRefs } from '../kit/SafeSessionMarkdown.tsx';
import type { OpenWorkItem } from '../kit/work-ref.ts';
import { Button, toast, useClosed } from '../kit/ui/index.ts';
import { BackToList, timeLabel } from './parts.tsx';
import { useWorkRefs } from './work-refs.ts';
import './liaison.css';

const endpoint = '/api/agent-rounds';
const mostRows = 1000;

const at = ({ id, profile }: Pick<AgentRound, 'id' | 'profile'>, action = '') =>
  `${endpoint}/${encodeURIComponent(id)}${action}${profile === undefined ? '' : `?${new URLSearchParams({ profile })}`}`;
const write = (round: Pick<AgentRound, 'id' | 'profile'>, action: string, body: object) =>
  hostJson(at(round, action), { method: 'POST', body, signal: new AbortController().signal, timeoutMs: 30_000 });

export type LetterToPass = { round: AgentRound; onPassed: () => void };
export const passLetter = (round: AgentRound, session: string, note: string) =>
  write(round, '/pass', { session, ...(note && { note }) });

export function useUnhandled(enabled: boolean, open: boolean) {
  const [data, setData] = useState<AgentIndex>();
  const [error, setError] = useState<string>();
  const [again, setAgain] = useState(0);
  const reload = useCallback(() => setAgain(value => value + 1), []);
  const lost = useReadAgain(reload);
  usePoll(async signal => {
    try {
      const next = await hostJson(`${endpoint}?pending=${open ? mostRows : 0}`, { signal, timeoutMs: 30_000 }) as AgentIndex;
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

function Letter({ round, onOpenWorkItem, onPass, onChanged }: {
  round: AgentRound; onOpenWorkItem?: OpenWorkItem; onPass: (anchor: HTMLElement) => void; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false), [marking, setMarking] = useState(false);
  const closed = useClosed();
  const url = at(round), { current } = useScopedRead(`${url} ${round.lastId}`, open, useCallback(readLetters(url), [url]), errorText);
  const left = round.returned ?? round.gone, refs = useWorkRefs(onOpenWorkItem && (id => onOpenWorkItem(id, { profile: round.profile })));
  async function mark(done: boolean) {
    setMarking(true);
    try {
      await write(round, '/done', { done });
      onChanged();
      if (done) toast(`标成办完了，${round.from.mine ? partyName(round.from) : round.from.person}那边不会收到回信。`, { durationMs: 7000, action: { label: '撤销', run: () => void mark(false) } });
    } catch (caught) { toast(`没有标上：${errorText(caught)}`, { tone: 'error' }); }
    finally { if (!closed.current) setMarking(false); }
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
      {left !== undefined ? <small>{left ? `「${left}」` : '原来的会话'}归档了，退了回来</small> : round.reading && <small>联络员正在看</small>}
      <Button kind="plain" size="small" busy={marking} onClick={() => void mark(true)}>办完了</Button>
      <Button size="small" onClick={event => onPass(event.currentTarget)}>选会话处理</Button>
    </div>
  </li>;
}

export function Liaison({ unhandled: { data, error, reload, total, rows }, hubName, onBack, onModels, onOpenWorkItem, onPass, children }: {
  unhandled: ReturnType<typeof useUnhandled>; hubName: (profile: string) => string;
  onBack: () => void; onModels: () => void; onOpenWorkItem?: OpenWorkItem; onPass: (letter: LetterToPass, anchor: HTMLElement) => void; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current!.focus({ preventScroll: true }), []);
  const refs = useWorkRefs(onOpenWorkItem);
  const elsewhere = data?.hubs.filter(({ receiver }) => receiver) ?? [];
  return <section className="team-messages-conversation liaison" aria-label="和联络员的对话" data-talk data-keyboard-slide="">
    <div className="team-messages-thread-head"><BackToList ref={back} open onBack={onBack} /><h3>联络员</h3>
      <span className="team-messages-thread-actions"><button type="button" className="shell-button team-messages-link" onClick={onModels}>设置模型</button></span></div>
    {error && <p className="team-messages-note" role="alert">{error}</p>}
    {data?.missing.map(({ profile, reason }) => <p key={profile} className="team-messages-note">没有列全：{reason}</p>)}
    {elsewhere.map(({ profile, receiver }) => <p key={profile} className="team-messages-note">
      {data!.hubs.length > 1 && `AIHub「${hubName(profile)}」：`}队友的信由主机 {receiver} 的联络员收。</p>)}
    {total > 0 && <section className="liaison-pending" aria-label="未处理">
      <button type="button" className="shell-button pf-disclosure-end liaison-pending-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <strong>未处理 {total}</strong><small>{!open && rows[0] && `最近一封：${partyName(rows[0].from)}`}</small></button>
      {open && <ul>{rows.map(round => <Letter key={`${round.profile ?? ''}/${round.id}`} round={round} onOpenWorkItem={onOpenWorkItem} onChanged={reload}
        onPass={anchor => onPass({ round, onPassed: reload }, anchor)} />)}</ul>}
    </section>}
    <WorkRefs.Provider value={refs}>{children}</WorkRefs.Provider>
  </section>;
}
