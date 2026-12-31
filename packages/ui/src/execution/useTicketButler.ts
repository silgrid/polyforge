import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, runnerName, type Session } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { call } from '@polyforge/ui/kit/browser';
import { useTopic } from '../kit/index.ts';
import { publishButler, readTicketButler, restartButler, type ButlerTicketRead } from './butler-client.ts';
import type { RunTicketButler } from './RunView.tsx';

export function useTicketButler(cell: string, project: string, wi: string, ticketButler?: RunTicketButler) {
  const [read, setRead] = useState<{ value?: ButlerTicketRead; error?: string }>();
  const [session, setSession] = useState<Session>();
  const [sessionError, setSessionError] = useState<string>();
  const [restarting, setRestarting] = useState<{ busy?: true; error?: string }>({});
  const [publishError, setPublishError] = useState<string>();
  const { transport, connectionKey } = ticketButler ?? {};
  const controller = useRef<AbortController>(undefined);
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
  useTopic(topics.run(cell, wi), reload, [], false);
  useTopic(topics.butler(cell, project), reload, [], false);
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
        if (!value.archived) ticketButler?.onOpened?.(`${connectionKey}/${cell}/${wi}`, value.id);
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
      setRestarting({ error: `无法重启${runnerName(wi)}：${errorText(error)}` });
    }
  }
  async function publish(sessionId: string, shared: boolean) {
    setPublishError(undefined);
    try {
      await publishButler(sessionId, shared);
      await reload();
    } catch (error) { setPublishError(`无法更改「公开给队友」：${errorText(error)}`); }
  }
  return { read, running, ended, target, session, sessionError, reload, restart, restarting, publish, publishError };
}
