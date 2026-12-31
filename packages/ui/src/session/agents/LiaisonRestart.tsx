import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Session } from '@polyforge/contract';
import { Button, ErrorDetail, toast, useAction } from '@polyforge/ui/kit/components';
import { HandoverDialog, HandoverSteps, type HandoverChange } from '../Handover.tsx';

export type HandOver = (session: Session, change: HandoverChange) => Promise<void>;

export const onDutyRow = (rows: readonly Session[], agent: string) => rows.find(row => row.onDuty && row.agent?.id === agent);

function useToldWhenDone(session?: Session) {
  const leaving = useRef<string>(undefined);
  useEffect(() => {
    if (!session) return;
    const { id, outdated, handover } = session;
    if (leaving.current && leaving.current !== id && !outdated) toast('联络员换好了。');
    leaving.current = outdated || handover?.step ? id : undefined;
  }, [session]);
}

export function LiaisonRestart({ session, handOver }: { session?: Session; handOver: HandOver }) {
  const [writingFor, setWritingFor] = useState<string>();
  useToldWhenDone(session);
  if (!session) return null;
  const { id } = session;
  const confirm = (text: string) => handOver(session, { type: 'handover', text });
  return <>
    <RestartStrip session={session} handOver={handOver} onWrite={() => setWritingFor(id)} />
    {writingFor === id && <HandoverDialog handover={{ timers: [], confirm, write: () => setWritingFor(undefined) }} />}
  </>;
}

function RestartStrip({ session, handOver, onWrite }: { session: Session; handOver: HandOver; onWrite: () => void }) {
  const asking = useAction();
  const { outdated, handover: { step, since, failed } = {} } = session;
  const send = (type: 'handover' | 'cancel_handover') => void asking.run(() => handOver(session, { type }));
  const strip = (state: 'stale' | 'going' | 'failed', children: ReactNode) =>
    <section className="liaison-restart session-handover-pop" data-state={state} aria-label="重启联络员">
      {children}
      {asking.error && <ErrorDetail className="desktop-form-error">{asking.error}</ErrorDetail>}
    </section>;

  if (step) return strip('going', <>
    <p role="status"><strong>{outdated ? '正在换上新写法' : '正在换到新会话'}</strong><span>信照收，不会丢。</span></p>
    <Button size="small" disabled={step === 'moving'} busy={asking.busy} onClick={() => send('cancel_handover')}>先不换</Button>
    <HandoverSteps step={step} since={since} />
  </>);
  if (!outdated) return null;
  if (failed !== undefined) return strip('failed', <>
    <p role="alert"><strong>没换成：{failed}。</strong><span>原来的还在收信，用的是改之前的写法。</span></p>
    <div className="session-handover-foot">
      <Button size="small" onClick={onWrite}>自己写说明</Button>
      <Button size="small" busy={asking.busy} onClick={() => send('handover')}>再试一次</Button>
    </div>
  </>);
  return strip('stale', <>
    <p role="status"><strong>联络员改过了，重启后生效</strong></p>
    <Button kind="primary" size="small" busy={asking.busy} onClick={() => send('handover')}>重启联络员</Button>
  </>);
}
