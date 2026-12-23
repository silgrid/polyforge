import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, type Session } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { call } from '@polyforge/ui/kit/browser';
import { useTopic } from '../kit/index.ts';
import { readTicketButler, restartButler, type ButlerTicketRead } from './butler-client.ts';
import type { RunTicketButler } from './RunView.tsx';

/** One ticket's butler, running or ended, with its session opened; read again when the ticket's run or butler changes. */
export function useTicketButler(cell: string, project: string, wi: string, ticketButler?: RunTicketButler) {
  const [read, setRead] = useState<{ value?: ButlerTicketRead; error?: string }>();
  const [session, setSession] = useState<Session>();
  const [sessionError, setSessionError] = useState<string>();
  const [restarting, setRestarting] = useState<{ busy?: true; error?: string }>({});
  const { transport, connectionKey } = ticketButler ?? {};
  const opened = useRef<string>(undefined);
  const controller = useRef<AbortController>(undefined);
  /** Settles once the read is shown, so what asked for it stays busy until then. */
  const reload = useCallback(async () => {
    controller.current?.abort();
    const { signal } = controller.current = new AbortController();
    try {
      const value = await readTicketButler(cell, project, wi, signal);
      if (!signal.aborted) setRead({ value });
    } catch (error) {
      if (!signal.aborted) setRead(current => ({ ...current, error: errorText(error) }));
    }
  }, [cell, project, wi]);
  useEffect(() => { void reload(); return () => controller.current?.abort(); }, [reload]);
  const seenTopics = useRef(new Set<string>());
  const refreshOn = (topic: string) => () => {
    if (!seenTopics.current.has(topic)) { seenTopics.current.add(topic); return; }
    return reload();
  };
  const runTopic = topics.run(cell, wi), butlerTopic = topics.butler(cell, project);
  useTopic(runTopic, refreshOn(runTopic));
  useTopic(butlerTopic, refreshOn(butlerTopic));
  const running = read?.value?.running;
  const ended = read?.value?.ended;
  const target = running ?? ended;
  const targetKey = running ? `running:${running.sessionId ?? ''}:${running.generation}` : ended ? `ended:${ended.sessionId}` : '';
  useEffect(() => {
    if (!transport || !connectionKey || !target?.sessionId) { setSession(undefined); setSessionError(undefined); return; }
    const opening = new AbortController();
    setSession(undefined);
    setSessionError(undefined);
    call(transport, 'butlerSession', { key: connectionKey, cell, project, wi }).then(
      value => {
        if (opening.signal.aborted) return;
        if (opened.current && opened.current !== value.id && !value.archived) ticketButler?.moveDraft?.(opened.current, value.id);
        opened.current = value.id;
        setSession(value);
      },
      error => { if (!opening.signal.aborted) setSessionError(errorText(error)); });
    return () => opening.abort();
  }, [transport, connectionKey, cell, project, wi, targetKey]);
  async function restart() {
    setRestarting({ busy: true });
    try {
      await restartButler(cell, project, wi);
      await reload();
      setRestarting({});
      return true;
    } catch (error) {
      setRestarting({ error: `无法重启票管家：${errorText(error)}` });
    }
  }
  return { read, running, ended, target, session, sessionError, reload, restart, restarting };
}
