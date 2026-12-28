import { useEffect, useRef, useState } from 'react';
import type { NativeProgress, NativeRequestAction } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import type { SshTarget } from '../../shared/client-app-bridge.ts';
import { settleRemote } from '../client-workstations.ts';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import { pollsItself } from './install-progress.ts';

const { busy: busyCopy, install: installCopy, manage: manageCopy } = WORKSTATION_COPY;

type Reply = Extract<Awaited<ReturnType<NativeRemoteBridge['action']>>, { ok: true }>;

export function useNativeSession({ bridge, ssh, initial, pending, act, background, onReply, onBusy, adopt }: {
  bridge: Pick<NativeRemoteBridge, 'action'>;
  ssh?: NativeSetupSsh;
  initial?: SshTarget;
  pending: boolean;
  act(key: string, label: string, work: () => Promise<void>): void;
  background(work: () => Promise<void>): void;
  onReply(reply: Reply): void;
  onBusy: 'follow' | 'wait';
  adopt?: {
    resumed(): void;
    /** False: the record is not one to follow. */
    seen(progress: NativeProgress): boolean;
  };
}) {
  const [session, setSession] = useState<string>();
  const [login, setLogin] = useState<SshTarget>(initial ?? { host: '', port: 22, user: 'root' });
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [auto, setAuto] = useState(false);
  const [notice, setNotice] = useState('');
  const active = useRef<string>(undefined);
  const latest = useRef<NativeProgress | null>(null);
  const ordinary = !!ssh && login.user !== 'root';
  // Double-quoted so the shell expands $HOME (a quoted ~ would not expand).
  const hostJson = ordinary ? '"$HOME/.local/state/polyforge/station/host/host-op.json"' : '/var/lib/polyforge/station/host/host-op.json';

  function detach() {
    const id = active.current;
    active.current = undefined;
    return id;
  }
  function close() {
    const id = detach();
    if (id) void ssh?.close(id).catch(() => {});
  }
  useEffect(() => close, [ssh]);

  function connect(id: string, target = login) {
    active.current = id;
    setSession(id);
    setLogin(target);
  }
  function release() {
    setSession(undefined);
    setAuto(false);
    return detach();
  }
  function disconnect() {
    close();
    setSession(undefined);
    clear();
    setNotice('');
  }

  function follow() {
    const now = latest.current;
    if (!now) return;
    const wanted = adopt?.seen(now) ?? true;
    setAuto(wanted && pollsItself(now, onBusy));
  }
  function clear() {
    latest.current = null;
    setProgress(null);
    setAuto(false);
  }

  async function request(id: string, input: NativeRemoteAction): Promise<Reply> {
    const reply = await settleRemote(() => bridge.action(id, input));
    if (active.current !== id) throw Object.assign(new Error(reply.ok ? manageCopy.failed : reply.message), { stale: true });
    if (!reply.ok) throw Object.assign(new Error(reply.message), { reason: reply.reason });
    onReply(reply);
    if (reply.progress === undefined) return reply;
    if (!reply.progress || reply.progress.status === 'expired') clear();
    else {
      latest.current = reply.progress;
      setProgress(reply.progress);
      follow();
    }
    if (reply.progress?.status === 'expired') setNotice(installCopy.expired);
    return reply;
  }
  async function poll(id: string) {
    try { await request(id, { action: 'poll' }); }
    catch (error) { setAuto(false); throw error; }
  }

  useEffect(() => {
    if (!auto || !session || pending) return;
    const timer = setTimeout(() => background(() => poll(session)), 2000);
    return () => clearTimeout(timer);
    // `progress` re-arms the loop even when a fast reply batches the pending flip into one commit.
  }, [auto, session, pending, progress]);

  function ask(key: string, input: Omit<Extract<NativeRemoteAction, { action: 'request' }>, 'action'>) {
    if (!session) return;
    act(key, manageCopy.requesting, async () => {
      setNotice('');
      setProgress(now => now && { ...now, requestTarget: undefined });
      try {
        const reply = await request(session, { action: 'request', ...input });
        setNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      } finally { await poll(session).catch(() => {}); }
    });
  }
  function change(action: NativeRequestAction) {
    if (progress?.requestTarget) ask(action, { request: action, target: progress.requestTarget });
  }
  function endOther() {
    const busy = progress?.busy;
    if (busy) ask('end', { request: 'cancel', target: { id: busy.id, attempt: busy.attempt }, other: { kind: busy.kind, client: busy.client } });
  }
  function resume() {
    if (!session) return;
    act('resume', manageCopy.requesting, async () => {
      try {
        await request(session, { action: 'resume-interrupted' });
        adopt?.resumed();
      } finally { setAuto(true); }
    });
  }

  return { session, login, ordinary, hostJson, progress, auto, setAuto, notice, setNotice, active, connect, release, disconnect,
    request, follow, clear, change, endOther, resume };
}
