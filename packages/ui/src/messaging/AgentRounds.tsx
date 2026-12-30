import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { agentRoundGroups, errorText } from '@polyforge/contract';
import type { AgentIndex, AgentNotice, AgentRound, AgentRoundGroup, AgentRoundLetter } from '@polyforge/contract';
import { useReadAgain } from '../kit/after-outage.ts';
import { AgentProgressLine } from '../kit/AgentProgressLine.tsx';
import { partyName, roundStates } from '../kit/agent-party.ts';
import { FoldedMarkdown } from '../kit/FoldedMarkdown.tsx';
import { connectionLost, hostJson } from '../kit/host-login.ts';
import { useBackLayer, usePhone } from '../kit/mobile-shell.ts';
import { ListEnd } from '../kit/PagedList.tsx';
import { plainTitle } from '../kit/plain-lines.ts';
import { usePoll } from '../kit/poll.ts';
import { WorkRefs } from '../kit/SafeSessionMarkdown.tsx';
import type { OpenWorkItem } from '../kit/work-ref.ts';
import { BackIcon } from '../kit/ui/icons.tsx';
import { Button, toast, useClosed } from '../kit/ui/index.ts';
import { endDraft } from './message-drafts.ts';
import { asksOwner, openable, roundParties, shortName, type TakenRound } from './agent-round.ts';
import { roundsAt, withLastRounds } from './last-rounds.ts';
import { ListRow, timeLabel, WorkItemLink } from './parts.tsx';
import { useStreamEnd } from './stream-end.ts';
import { roundKey, useTakenRounds } from './taken-rounds.ts';
import { useWorkRefs } from './work-refs.ts';
import './agent-rounds.css';

const endpoint = '/api/agent-rounds';
type Groups = Record<AgentRoundGroup, number>;
const steps: Groups = { pending: 20, away: 20, local: 10, done: 20 };
const labels: Record<AgentRoundGroup, string> = { pending: '待处理', away: '其他主机', local: '本机', done: '已归档' };
const maxRows = 1000;
const takenRows = 200;

const at = ({ id, profile }: Pick<AgentRound, 'id' | 'profile'>, action = '') =>
  `${endpoint}/${encodeURIComponent(id)}${action}${profile === undefined ? '' : `?${new URLSearchParams({ profile })}`}`;

const foldKey = 'polyforge.agent-folded';
function storedFolds(): ReadonlySet<AgentRoundGroup> {
  try {
    const stored = globalThis.localStorage?.getItem(foldKey);
    if (typeof stored === 'string') return new Set(agentRoundGroups.filter(group => stored.split(' ').includes(group)));
  } catch {}
  return new Set(['done']);
}
function storeFolds(folded: ReadonlySet<AgentRoundGroup>) {
  try { globalThis.localStorage?.setItem(foldKey, [...folded].join(' ')); } catch {}
}

function withMoved(index: AgentIndex, row: Pick<AgentRound, 'id' | 'profile'>, done: boolean): AgentIndex {
  const change: Partial<Groups> = {};
  const groups = Object.fromEntries(Object.entries(index.groups).map(([group, { total, rows }]) => {
    const left = rows.filter(other => roundKey(other) !== roundKey(row));
    const more = change[group as AgentRoundGroup] = left.length - rows.length + Number(done && group === 'done');
    return [group, { total: total + more, rows: left }];
  }));
  return { ...index, groups, hubs: index.hubs.map(hub => hub.profile !== row.profile ? hub
    : { ...hub, total: Object.fromEntries(agentRoundGroups.map(group => [group, (hub.total[group] ?? 0) + (change[group] ?? 0)])) }) };
}

export function useAgentRounds(enabled: boolean, open: boolean, sessionName: (id: string) => string | undefined, drafted?: string) {
  const [data, setData] = useState<AgentIndex>();
  const [part, setPart] = useState<{ hub: string; index: AgentIndex }>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(enabled);
  const [refresh, setRefresh] = useState(0);
  const [shown, setShown] = useState(steps);
  const [folded, setFolded] = useState(storedFolds);
  const [unfinished, setUnfinished] = useState(false);
  const [watching, setWatching] = useState(false);
  const [answers, setAnswers] = useState(0);
  const taken = useTakenRounds(sessionName);
  taken.useSettled(data);
  const answered = useRef<string>(undefined);
  const lost = useReadAgain(() => setRefresh(value => value + 1));
  const connected = [...new Set([...data?.hubs ?? [], ...data?.missing ?? []].map(({ profile }) => profile))].sort();
  const hubs = connected.length > 1 ? connected : [];
  const hub = hubs.find(profile => profile === part?.hub);
  const listed = (group: AgentRoundGroup) => !open || (!watching && (folded.has(group) || (unfinished && group === 'done'))) ? 0 : shown[group];
  const wanted = (group: AgentRoundGroup) => group === 'pending' && (taken.any || hub) ? Math.max(shown.pending, takenRows) : hub ? 0 : listed(group);
  const queryOf = (count: typeof wanted) => new URLSearchParams(agentRoundGroups.map(group => [group, String(count(group))])).toString();
  const query = queryOf(wanted), partQuery = open && hub && `${queryOf(listed)}&${new URLSearchParams({ profile: hub })}`;
  const asked = `${refresh} ${query} ${partQuery}`;
  usePoll(async signal => {
    const first = answered.current !== asked;
    if (first) { setLoading(true); setError(undefined); }
    try {
      const read = (query: string) => hostJson(`${endpoint}?${query}`, { signal, timeoutMs: 30_000 }) as Promise<AgentIndex>;
      const [next, own] = await Promise.all([read(query), partQuery ? read(partQuery) : undefined]);
      if (signal.aborted) return;
      setData(before => withLastRounds(next, before, group => (open && !hub) || wanted(group) ? wanted(group) : undefined));
      if (own) setPart(before => before && { ...before, index: withLastRounds(own, before.index, listed) });
      setAnswers(value => value + 1);
      setError(undefined);
    } catch (caught) {
      if (signal.aborted) return;
      if (connectionLost(caught)) { lost(); return; }
      if (first) setError(errorText(caught));
    }
    if (signal.aborted) return;
    answered.current = asked;
    setLoading(false);
  }, enabled ? 15_000 : undefined, [enabled, refresh, query, partQuery, drafted], enabled);

  return { data: hub ? part!.index : data, hubs, hub, error, loading, shown, folded, unfinished, setUnfinished, setWatching, answers, taken,
    unread: (data?.groups.pending?.total ?? 0) - (data?.groups.pending?.rows.filter(row => taken.by(row)).length ?? 0) + (data?.notices.filter(notice => !notice.read).length ?? 0),
    pick: (profile: string) => setPart(profile ? { hub: profile, index: roundsAt(data!, profile) } : undefined),
    reload: () => setRefresh(value => value + 1),
    more: (group: AgentRoundGroup, rows: number) => setShown(current => ({ ...current, [group]: Math.min(maxRows, rows + steps[group]) })),
    fold(group: AgentRoundGroup) {
      const next = new Set(folded);
      if (!next.delete(group)) next.add(group);
      setFolded(next);
      storeFolds(next);
    },
    moved(row: Pick<AgentRound, 'id' | 'profile'>, done: boolean) {
      setData(current => current && withMoved(current, row, done));
      setPart(current => current && { ...current, index: withMoved(current.index, row, done) });
    },
    read: (ids: string[]) => setData(current => current && ({ ...current,
      notices: current.notices.map(notice => ids.includes(notice.id) ? { ...notice, read: true } : notice) })),
  };
}
type Rounds = ReturnType<typeof useAgentRounds>;

const reminderKinds = [
  { prefix: 'ready-wait:', title: (count: number) => `${count} 张票提交后一直没开跑` },
  { prefix: 'failure:', title: (count: number) => `${count} 条回复没有送到` },
  { prefix: '', title: (count: number) => `${count} 条其他提醒` },
];
function reminderCards(notices: AgentNotice[]) {
  const kindOf = (id: string) => reminderKinds.find(kind => id.startsWith(kind.prefix))!;
  return reminderKinds.flatMap(kind => {
    const rows = notices.filter(notice => kindOf(notice.id) === kind).sort((a, b) => b.at.localeCompare(a.at));
    return rows.length ? [{ kind: kind.prefix, title: kind.title(rows.length), at: rows[0]!.at, rows }] : [];
  });
}

function ReminderCards({ cards, onOpenWorkItem }: { cards: ReturnType<typeof reminderCards>; onOpenWorkItem?: OpenWorkItem }) {
  const undelivered = (rows: AgentNotice[]) => {
    const counts = Map.groupBy(rows, ({ session }) => session ? `会话「${session}」没有收到` : '一个已经不在的会话');
    return [...counts].map(([line, { length }]) => <li key={line}><span>{line}{length > 1 && `（${length} 条）`}</span></li>);
  };
  return cards.map(({ kind, title, at, rows }, index) => <details key={kind} className="team-messages-card" open={index === 0}>
    <summary><strong>{title}</strong><time dateTime={at} title={at}>{timeLabel(at, true)}</time></summary>
    <ul>{kind === 'failure:' ? undelivered(rows) : rows.map(({ id, wi, slug, reason, text }) => <li key={id}>
      {wi && (onOpenWorkItem ? <WorkItemLink id={wi} label={slug} open={id => onOpenWorkItem(id, { slug })} inline /> : <b>{slug ?? wi}</b>)}
      <span>{reason ?? text}</span></li>)}</ul>
  </details>);
}

const waiting = ({ state }: OpenRound) => state !== 'sent' && state !== 'done';

type OpenRound = Omit<AgentRound, 'state'> & { state?: AgentRound['state'] };
function RoundState({ state, taken }: Pick<OpenRound, 'state'> & { taken?: { name: string } }) {
  if (taken) return <span className="agent-round-state" title={taken.name}>已交给「{shortName(taken.name)}」</span>;
  return state && <span className="agent-round-state" data-asks={asksOwner(state) || undefined}>{roundStates[state]}</span>;
}

function GroupIcon({ group }: { group: AgentRoundGroup }) {
  const path = group === 'away' ? <><circle cx="8" cy="8" r="6.2" /><path d="M1.8 8h12.4M8 1.8c4 4 4 8.4 0 12.4M8 1.8c-4 4-4 8.4 0 12.4" /></>
    : group === 'local' ? <><rect x="1.8" y="2.5" width="12.4" height="8.5" rx="1.2" /><path d="M5.5 13.5h5M8 11v2.5" /></> : undefined;
  return path && <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">{path}</svg>;
}

function Group({ group, rounds, children }: { group: AgentRoundGroup; rounds: Rounds; children: ReactNode }) {
  const body = useId(), open = !rounds.folded.has(group);
  return <section className="agent-group" data-group={group} aria-label={labels[group]}>
    <h3><button type="button" className="shell-button pf-disclosure-end" aria-expanded={open} aria-controls={body} onClick={() => rounds.fold(group)}>
      <GroupIcon group={group} /><span>{labels[group]}</span><i>{rounds.data!.groups[group]!.total}</i></button></h3>
    <div id={body} hidden={!open}>{open && children}</div>
  </section>;
}

function useLetters(round: OpenRound | undefined) {
  const [read, setRead] = useState<{ key: string; letters?: AgentRoundLetter[]; error?: string }>();
  const [again, setAgain] = useState(0);
  const lost = useReadAgain(() => setAgain(value => value + 1));
  const key = round && roundKey(round);
  useEffect(() => {
    if (!round || !key) return;
    const controller = new AbortController();
    void hostJson(at(round), { signal: controller.signal, timeoutMs: 30_000 }).then(answer => {
      if (!controller.signal.aborted) setRead({ key, letters: (answer as { letters: AgentRoundLetter[] }).letters });
    }, caught => {
      if (controller.signal.aborted) return;
      if (connectionLost(caught)) lost();
      else setRead(before => ({ ...(before?.key === key && before), key, error: errorText(caught) }));
    });
    return () => controller.abort();
  }, [key, round?.lastId, round?.state, again]);
  return read?.key === key ? read : undefined;
}

const reminders = 'reminders';

export function AgentRounds({ open, rounds, hubName, listWidth, onOpenWorkItem, onOpenSession, onTake }: {
  open: boolean; rounds: Rounds; hubName: (profile: string) => string; listWidth: number; onOpenWorkItem?: OpenWorkItem;
  onOpenSession: (id: string) => void; onTake: (taken: TakenRound, anchor: HTMLElement) => void;
}) {
  const { data, hubs, hub, error, loading, shown, unfinished } = rounds;
  const notices = data?.notices ?? [], cards = reminderCards(notices);
  const [chosen, setChosen] = useState<OpenRound | typeof reminders>();
  const [marking, setMarking] = useState(false);
  const closed = useClosed();
  const phone = usePhone();
  const back = useRef<HTMLButtonElement>(null), stream = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  const place = chosen && chosen !== reminders
    ? agentRoundGroups.find(group => data?.groups[group]?.rows.some(row => roundKey(row) === roundKey(chosen))) : undefined;
  const listed = place && data!.groups[place]!.rows.find(row => roundKey(row) === roundKey(chosen as OpenRound));
  const placed = useRef<AgentRoundGroup>(undefined);
  useEffect(() => { if (listed) { placed.current = place; setChosen(listed); } }, [listed]);
  useEffect(() => {
    const { rows, total } = (placed.current && data?.groups[placed.current]) ?? {};
    if (listed || !open || !rows || rows.length < total!) return;
    setChosen(current => current && current !== reminders && !data!.missing.some(({ profile }) => profile === current.profile) ? { ...current, state: undefined, progress: undefined } : current);
  }, [rounds.answers]);
  useEffect(() => {
    if (hub) setChosen(current => current && current !== reminders && current.profile === hub ? current : undefined);
  }, [hub]);
  const round = chosen === reminders ? undefined : listed ?? chosen;
  useEffect(() => rounds.setWatching(Boolean(round)), [Boolean(round)]);
  const taken = round && rounds.taken.by(round);
  const reminding = chosen === reminders && cards.length > 0;
  const read = useLetters(open ? round : undefined);
  const { letters } = read ?? {};
  useStreamEnd(stream, letters && `${read!.key} ${letters.at(-1)?.id}`);
  const openTicket = onOpenWorkItem && ((id: string) => onOpenWorkItem(id, round));
  const refs = useWorkRefs(openTicket);

  const unseen = open && reminding ? notices.filter(notice => !notice.read).map(notice => notice.id).join('\n') : '';
  useEffect(() => {
    if (!unseen) return;
    const controller = new AbortController();
    const ids = unseen.split('\n');
    void Promise.allSettled(ids.map(id => hostJson('/api/inbox/ack', { method: 'POST', body: { id }, signal: controller.signal, timeoutMs: 30_000 })))
      .then(results => {
        const done = ids.filter((_, index) => results[index]!.status === 'fulfilled');
        if (done.length && !controller.signal.aborted) rounds.read(done);
      });
    return () => controller.abort();
  }, [unseen, data]);

  function choose(next: typeof chosen) {
    setChosen(next);
    requestAnimationFrame(() => { if (back.current?.checkVisibility()) back.current.focus({ preventScroll: true }); });
  }
  function leave() {
    const row = list.current?.querySelector<HTMLButtonElement>('.team-messages-row[aria-pressed="true"]');
    setChosen(undefined);
    requestAnimationFrame(() => row?.focus({ preventScroll: true }));
  }
  const chosenOpen = Boolean(round || reminding);
  useBackLayer('panel-level', open && chosenOpen, () => {
    if (!back.current?.checkVisibility()) return false;
    leave();
  });

  async function mark(target: OpenRound, done: boolean) {
    setMarking(true);
    try {
      if (target.draft) await endDraft(target.id);
      else await hostJson(at(target, '/done'), { method: 'POST', body: { done }, signal: new AbortController().signal, timeoutMs: 30_000 });
      if (!closed.current) setChosen(current => current && current !== reminders && roundKey(current) === roundKey(target)
        ? { ...target, state: done ? 'done' : undefined, progress: undefined } : current);
      if (done) placed.current = 'done';
      rounds.moved(target, done);
      rounds.reload();
    } catch (caught) { toast(`${target.draft ? '没有停下' : '没有标上'}：${errorText(caught)}`, { tone: 'error' }); }
    finally { if (!closed.current) setMarking(false); }
  }

  const rows = (group: AgentRoundGroup) => data!.groups[group]!.rows.map(row => <button key={roundKey(row)} type="button"
    className="pf-list-row team-messages-row" aria-pressed={round !== undefined && roundKey(row) === roundKey(round)}
    title={plainTitle(row.title)} onClick={() => choose(row)}>
    <strong>{plainTitle(row.title)}</strong><time dateTime={row.lastAt} title={row.lastAt}>{timeLabel(row.lastAt, true)}</time>
    <span className="agent-round-line"><small>{roundParties(row)}</small>
      {!hub && hubs.length > 0 && row.profile && <span className="agent-round-hub" title={hubName(row.profile)}>{hubName(row.profile)}</span>}
      <RoundState state={row.state} taken={rounds.taken.by(row)} /></span>
    {row.progress && <AgentProgressLine progress={row.progress} />}</button>);
  const end = (group: AgentRoundGroup) => {
    const { total, rows: { length } } = data!.groups[group]!;
    if (length >= Math.min(total, maxRows)) return null;
    if (group === 'local') {
      return <button type="button" className="shell-button team-messages-link agent-group-more" disabled={shown.local > length && loading}
        onClick={() => rounds.more(group, length)}>再看 {steps.local} 条</button>;
    }
    return <ListEnd noun="来往" count={length} read={data} state={length < shown[group] && loading ? 'loading' : 'more'} onLoad={() => rounds.more(group, length)} />;
  };
  const target = round && round.state !== 'pending' ? openable(round) : undefined;
  const backButton = <button ref={back} type="button" className={`shell-button agent-back ${phone ? 'shell-icon-button team-messages-back' : 'team-messages-link'}`} aria-label="返回列表" title="返回列表"
    onClick={leave}><BackIcon />{!phone && '返回列表'}</button>;

  if (!data) return error ? <p className="team-messages-note" role="alert">{error}</p> : <p className="team-messages-note" role="status">正在读取…</p>;
  const groups = agentRoundGroups.filter(group => data.groups[group]?.total && !(group === 'done' && unfinished));
  const left = (['pending', 'away', 'local'] as const).reduce((sum, group) => sum + (data.groups[group]?.total ?? 0), 0);
  return <>
    {error && <p className="team-messages-note" role="alert">{error}</p>}
    <div className="team-messages-columns agent-columns" data-open={chosenOpen || undefined}
      style={{ '--team-contacts-width': `${listWidth}px` } as CSSProperties}>
      <section className="team-messages-conversation" aria-label="这件事的来往">
        {reminding ? <>
          <div className="team-messages-thread-head">{backButton}<h3>系统提醒</h3></div>
          <div className="team-messages-stream"><ReminderCards cards={cards} onOpenWorkItem={onOpenWorkItem} /></div>
        </> : !round ? <p className="team-messages-placeholder">从右侧选一件事</p> : <>
          <div className="team-messages-thread-head">{backButton}<h3 title={plainTitle(round.title)}>{plainTitle(round.title)}</h3>
            {round.state !== 'pending' && <span className="agent-round-actions">
              {target?.session ? <Button size="small" onClick={() => onOpenSession(target.session!)}>打开会话</Button>
                : target?.wi && onOpenWorkItem && <Button size="small" onClick={() => onOpenWorkItem(target.wi!, { profile: round.profile, slug: target.workItem })}>打开工单</Button>}
              {(!round.draft || waiting(round)) && <Button size="small" busy={marking} onClick={() => void mark(round, round.state !== 'done')}>
                {round.draft ? round.state === 'working' ? '停止' : '不要了' : round.state === 'done' ? '还没完' : '办完了'}</Button>}
            </span>}
          </div>
          <div className="agent-round-parties"><span>{roundParties(round)}</span><RoundState state={round.state} taken={taken} /></div>
          <div ref={stream} className="team-messages-stream">
            {letters && <WorkRefs.Provider value={refs}><ol aria-label="来往">{letters.map(letter => <li key={letter.id} className="team-messages-bubble" data-mine={!letter.from.agent && letter.from.mine}>
              <div className="team-messages-meta"><strong>{partyName(letter.from, true)}</strong>{letter.from.agent && <span className="agent-mark">AI</span>}
                {letter.at !== undefined && <time dateTime={letter.at} title={letter.at}>{timeLabel(letter.at)}</time>}</div>
              <FoldedMarkdown text={letter.text} asWritten />
              {letter.undelivered && <p className="agent-undelivered">{round.profile ? '这封信 7 天没有送到，不再送了。' : '这封信没有送到。'}</p>}
            </li>)}</ol></WorkRefs.Provider>}
            {letters && round.progress && <div className="agent-round-progress"><AgentProgressLine progress={round.progress} whole /></div>}
            {read?.error ? <p className="team-messages-note" role="alert">{read.error}</p>
              : !letters && <p className="team-messages-note" role="status">正在读取…</p>}
          </div>
          {round.state === 'pending' && <div className="agent-taking"><div>
            <p>{taken ? `已交给会话「${shortName(taken.name)}」，等它回信` : round.gone === undefined ? '还没有会话接这件事' : round.gone ? `原来的会话「${round.gone}」已删除` : '原来的会话已删除'}</p>
            <div><button type="button" className="shell-button team-messages-link" disabled={marking} onClick={() => void mark(round, true)}>办完了</button>
              {taken && <button type="button" className="shell-button team-messages-link" onClick={() => onOpenSession(taken.session)}>打开会话</button>}
              <button type="button" className="shell-button team-messages-link" disabled={!letters}
              onClick={event => onTake({ round, letters: letters!, onTaken: session => rounds.taken.take(round, session) }, event.currentTarget)}><b>{taken ? '换一个会话' : '选会话处理'}</b></button></div>
          </div></div>}
        </>}
      </section>
      <section className="team-messages-contacts" aria-label="Agent 的来往">
        <label className="agent-unfinished"><input type="checkbox" checked={unfinished} onChange={event => rounds.setUnfinished(event.target.checked)} />
          只看没完的（{left}）</label>
        <div ref={list} className="team-messages-contact-list">
          {cards.length > 0 && <ListRow name="系统提醒" at={notices.map(notice => notice.at).sort().at(-1)} sub={cards.map(card => card.title).join('，')}
            unread={notices.filter(notice => !notice.read).length} pressed={reminding} onSelect={() => choose(reminders)} />}
          {data.missing.map(({ profile, reason }) => <p key={profile} className="team-messages-note">没有列全：{reason}</p>)}
          {groups.map(group => <Group key={group} group={group} rounds={rounds}>
            {rows(group)}
            {end(group)}
          </Group>)}
          {!groups.length && <p className="team-messages-note">{unfinished ? '没有没完的事' : '还没有来往'}</p>}
        </div>
      </section>
    </div>
  </>;
}
