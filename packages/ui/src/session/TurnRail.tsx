import { useContext, useImperativeHandle, useLayoutEffect, useMemo, useState } from 'react';
import type { Ref, RefObject } from 'react';
import type { Message } from '@polyforge/contract';
import { sentAttachments } from '../kit/session-upload.ts';
import { ownWords } from './quoted-message.ts';
import { TicketWordsContext } from './TicketInput.tsx';
import { readTicketInput } from './ticket-input.ts';
import type { TicketMembers } from './ticket-input.ts';
import { excerpt } from './composer-state.ts';

export type Turn = { key: string; entryId?: string; text: string; message?: Message; requestId?: string };
export type TrackTurn = (key?: string) => void;

const margin = 40;

export function TurnRail({ turns, seeking, targetPrefix, rail, thread, follow, track, ticketInputs, members, onJump }: {
  turns: readonly Turn[]; seeking?: string; targetPrefix: string; rail: RefObject<HTMLElement | null>; thread: RefObject<HTMLElement | null>;
  follow: RefObject<boolean>; track: Ref<TrackTurn>; ticketInputs: boolean; members: TicketMembers; onJump: (turn: Turn) => Promise<void>;
}) {
  const words = useContext(TicketWordsContext);
  const [reading, setReading] = useState<string>();
  const at = turns.findIndex(turn => turn.key === reading);
  const current = at < 0 ? turns.length - 1 : at;
  const labels = useMemo(() => turns.map(({ text, message }, index) => {
    const input = ticketInputs && message ? readTicketInput(message, words, members).at(-1)! : undefined;
    const said = input ? `${input.who}：${sentAttachments(ownWords(input.line)).text}` : ticketInputs ? '' : sentAttachments(ownWords(text)).text;
    const preview = excerpt(said, 72);
    return `第 ${index + 1} 轮${preview ? `：${preview}` : ''}`;
  }), [turns, ticketInputs, words, members]);

  useImperativeHandle(track, () => key => setReading(key ?? turnAtTop()));
  function turnAtTop() {
    if (!thread.current || follow.current) return;
    const edge = thread.current.getBoundingClientRect().top + margin;
    const loaded = turns.flatMap(({ message }, index) => message ? [index] : []);
    let low = 0;
    let high = loaded.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (document.getElementById(`${targetPrefix}-${turns[loaded[middle]!]!.key}`)!.getBoundingClientRect().top <= edge) low = middle + 1;
      else high = middle;
    }
    return turns[Math.max(0, (loaded[low] ?? turns.length) - 1)]!.key;
  }

  useLayoutEffect(() => { if (follow.current) setReading(undefined); }, [turns.length, follow]);
  useLayoutEffect(() => {
    const nav = rail.current!;
    const list = nav.querySelector('ol')!;
    const box = nav.getBoundingClientRect();
    const marker = list.children[current]!.getBoundingClientRect();
    const by = marker.top < box.top ? marker.top - box.top : Math.max(0, marker.bottom - box.bottom);
    nav.scrollTop += by;
    list.scrollTop += by;
  }, [current, turns.length, rail]);

  return <nav ref={rail} className="session-turn-rail" aria-label="会话轮次" onKeyDown={event => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const markers = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    const index = markers.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? markers.length - 1
      : Math.max(0, Math.min(markers.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
    markers[next].focus();
  }}>
    <ol>{turns.map((turn, index) => {
      const busy = turn.key === seeking;
      const label = `${labels[index]}${busy ? '（正在读取…）' : ''}`;
      return <li key={turn.key}><button type="button" aria-label={label} title={label} aria-controls={`${targetPrefix}-${turn.key}`}
        aria-current={index === current ? 'location' : undefined} aria-busy={busy || undefined} onClick={() => void onJump(turn)} /></li>;
    })}</ol>
  </nav>;
}
