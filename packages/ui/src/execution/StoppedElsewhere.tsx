import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { dateMinute, hostJson } from '@polyforge/ui/kit/browser';

type Stopped = { slug: string; stopped?: { at: string; machine?: string; note?: string } };

/** A parked ticket this host has no run of: when, where and why it stopped, and what to say to go on. */
export function StoppedElsewhere({ profile, wi }: { profile: string; wi: string }) {
  const [item, setItem] = useState<Stopped>();
  const [error, setError] = useState('');
  useEffect(() => {
    const reading = new AbortController(), { signal } = reading;
    hostJson(`/api/polyforge/work-items/${encodeURIComponent(wi)}?${new URLSearchParams({ profile })}`, { signal }).then(
      read => { if (!signal.aborted) setItem((read as { item: Stopped }).item); },
      reason => { if (!signal.aborted) setError(errorText(reason)); });
    return () => reading.abort();
  }, [profile, wi]);
  if (error) return <p className="run-error" role="alert">{error}</p>;
  if (!item) return <p role="status">正在读取停下的原因…</p>;
  const { slug, stopped } = item;
  if (!stopped) return <p role="status">本机没有此工单的运行记录，没有可读的执行步骤。</p>;
  const { at, machine, note } = stopped;
  return <div className="run-stopped" role="status">
    <p>这张票 {dateMinute(at)} {machine && <>在主机 <code>{machine}</code> 上</>}停下，本机没有它的执行步骤。</p>
    {note ? <><p>停下的原因（原文）：</p><p className="run-stopped-note">{note}</p></> : <p>没有记下原因。</p>}
    <p>要接着做，在会话里说「接着跑 {slug}」，由这台主机领过来；活已经做完，就说「把 {slug} 关成完成」，等它的票会接着跑；不做了，就说「取消 {slug}」。</p>
  </div>;
}
