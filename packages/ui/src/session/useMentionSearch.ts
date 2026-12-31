import { useEffect, useMemo, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { SessionAgents } from '@polyforge/contract';
import type { AihubAgents, LocalAgent } from '@polyforge/contract/host';
import { hostJson } from '../kit/host-login.ts';
import { agentMentions, aihubMentions, aihubWord, localMentions, mentionMatches, visibleLocalMentions } from './session-mentions.ts';
import type { MentionRow } from './session-mentions.ts';

const fresh = 10_000;
const typingPauseMs = 200;
const timeoutMs = 30_000;

type Local = { rows?: MentionRow[]; error?: string; at: number };
type Agents = { answer?: SessionAgents; error?: string; at: number };
type Others = { query?: string; rows: MentionRow[]; next?: string; error?: string; loading: boolean; at: number };

export function useMentionSearch(sessionId: string, query: string | undefined) {
  const open = query !== undefined;
  const [local, setLocal] = useState<Local>({ at: 0 });
  const [agents, setAgents] = useState<Agents>({ at: 0 });
  const [others, setOthers] = useState<Others>({ rows: [], loading: false, at: 0 });
  const paging = useRef<AbortController>(undefined);

  useEffect(() => {
    if (!open || Date.now() - local.at < fresh) return;
    const { signal, abort } = abortable();
    Promise.all(['', '?role=butler'].map(role => hostJson(`/api/local-agents${role}`, { signal, timeoutMs }))).then(
      answers => setLocal({ rows: localMentions(answers.flatMap(body => (body as { agents: LocalAgent[] }).agents), sessionId), at: Date.now() }),
      failure => { if (!signal.aborted) setLocal(current => ({ ...current, error: errorText(failure), at: Date.now() })); });
    return abort;
  }, [open, sessionId]);

  useEffect(() => {
    if (!open || Date.now() - agents.at < fresh) return;
    const { signal, abort } = abortable();
    hostJson(`/api/sessions/${encodeURIComponent(sessionId)}/agents`, { signal, timeoutMs }).then(
      body => setAgents({ answer: body as unknown as SessionAgents, at: Date.now() }),
      failure => { if (!signal.aborted) setAgents(current => ({ ...current, error: errorText(failure), at: Date.now() })); });
    return abort;
  }, [open, sessionId]);

  function read(q: string, signal: AbortSignal, after?: string) {
    setOthers(current => ({ ...current, loading: true }));
    const word = aihubWord(q);
    const search = new URLSearchParams({ session: sessionId, ...(word && { q: word }), ...(after && { after }) });
    return hostJson(`/api/aihub-agents?${search}`, { signal, timeoutMs }).then(body => {
      if (signal.aborted) return;
      const answer = body as unknown as AihubAgents;
      const found = aihubMentions(answer).filter(row => word === q || mentionMatches(row, q));
      setOthers(current => {
        const old = after ? current.rows : [];
        return { query: q, rows: [...old, ...found.filter(row => !old.some(({ address }) => address === row.address))], next: answer.next_cursor,
          error: answer.missing?.join('；') ?? (after ? current.error : undefined), loading: false, at: Date.now() };
      });
    }, failure => {
      if (signal.aborted) return;
      setOthers(current => ({ ...(after ? current : { rows: [] }), query: q, error: errorText(failure), loading: false, at: Date.now() }));
    });
  }
  useEffect(() => {
    if (query === undefined || (others.query === query && !others.loading && Date.now() - others.at < fresh)) return;
    const { signal, abort } = abortable();
    const pause = setTimeout(() => void read(query, signal), query ? typingPauseMs : 0);
    return () => {
      clearTimeout(pause);
      abort();
    };
  }, [query, sessionId]);
  useEffect(() => () => paging.current?.abort(), [query, sessionId]);

  const localRows = useMemo(() => open ? visibleLocalMentions(local.rows ?? [], query) : [], [open, local.rows, query]);
  const agentRows = useMemo(() => open ? agentMentions(agents.answer?.agents ?? [], query) : [], [open, agents.answer, query]);
  const otherRows = useMemo(() => !open ? [] : others.query === query ? others.rows : others.rows.filter(row => mentionMatches(row, query)),
    [open, others.query, others.rows, query]);
  return {
    local: { rows: localRows, error: local.error, loading: !local.rows && !local.error },
    agents: { rows: agentRows, error: agents.answer?.refused ?? agents.error, loading: !agents.answer && !agents.error },
    others: { rows: otherRows, error: others.error, loading: others.loading || others.query !== query, next: others.query === query ? others.next : undefined },
    async more() {
      if (query === undefined || others.loading || others.query !== query || !others.next) return;
      paging.current = new AbortController();
      await read(query, paging.current.signal, others.next);
    },
  };
}

function abortable() {
  const controller = new AbortController();
  return { signal: controller.signal, abort: () => controller.abort() };
}
