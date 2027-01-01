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
    if (leaving.current && leaving.current !== id && !outdated) toast('联络员已切换。');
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
    <p role="status"><strong>{outdated ? '正在应用新配置' : '正在切换到新会话'}</strong><span>来信照常接收，不会丢失。</span></p>
    <Button size="small" disabled={step === 'moving'} busy={asking.busy} onClick={() => send('cancel_handover')}>暂不切换</Button>
    <HandoverSteps step={step} since={since} />
  </>);
  if (!outdated) return null;
  if (failed !== undefined) return strip('failed', <>
    <p role="alert"><strong>切换失败：{failed}。</strong><span>原会话仍在收信，继续使用修改前的配置。</span></p>
    <div className="session-handover-foot">
      <Button size="small" onClick={onWrite}>自己写说明</Button>
      <Button size="small" busy={asking.busy} onClick={() => send('handover')}>重试</Button>
    </div>
  </>);
  return strip('stale', <>
    <p role="status"><strong>联络员已修改，重启后生效</strong></p>
    <Button kind="primary" size="small" busy={asking.busy} onClick={() => send('handover')}>重启联络员</Button>
  </>);
}
