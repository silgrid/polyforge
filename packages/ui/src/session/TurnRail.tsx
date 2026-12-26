import { useContext, useImperativeHandle, useLayoutEffect, useMemo, useState } from 'react';
import type { Ref, RefObject } from 'react';
import type { Message } from '@polyforge/contract';
import { sentAttachments } from '../kit/session-upload.ts';
import { TicketWordsContext } from './TicketInput.tsx';
import { readTicketInput } from './ticket-input.ts';
import type { TicketMembers } from './ticket-input.ts';
import { excerpt } from './useSessionPane.tsx';

/** A user message of the session: `message` once it is loaded, `text` the start of it before. */
export type Turn = { key: string; entryId?: string; text: string; message?: Message };
/** Makes turn `key` the current one, or without a key the one the thread shows at its top. */
export type TrackTurn = (key?: string) => void;

/** A turn counts as read from this far under the thread's top. */
const margin = 40;

/** 「会话轮次」: a marker per turn of the whole session, the turn being read the bigger one. */
export function TurnRail({ turns, seeking, targetPrefix, rail, thread, follow, track, ticketInputs, members, onJump }: {
  turns: readonly Turn[]; seeking?: string; targetPrefix: string; rail: RefObject<HTMLElement | null>; thread: RefObject<HTMLElement | null>;
  follow: RefObject<boolean>; track: Ref<TrackTurn>; ticketInputs: boolean; members: TicketMembers; onJump: (turn: Turn) => Promise<void>;
}) {
  const words = useContext(TicketWordsContext);
  // The turn being read, kept here so that scrolling into the next renders the rail alone. None: the latest, whichever that is.
  const [reading, setReading] = useState<string>();
  const at = turns.findIndex(turn => turn.key === reading);
  const current = at < 0 ? turns.length - 1 : at;
  const labels = useMemo(() => turns.map(({ text, message }, index) => {
    // Who gave a ticket's input its whole text says: a turn not loaded has its number alone.
    const input = ticketInputs && message ? readTicketInput(message, words, members).at(-1)! : undefined;
    const said = input ? `${input.who}：${sentAttachments(input.line).text}` : ticketInputs ? '' : sentAttachments(text).text;
    const preview = excerpt(said, 72);
    return `第 ${index + 1} 轮${preview ? `：${preview}` : ''}`;
  }), [turns, ticketInputs, words, members]);

  useImperativeHandle(track, () => key => setReading(key ?? turnAtTop()));
  function turnAtTop() {
    if (!thread.current || follow.current) return;
    const edge = thread.current.getBoundingClientRect().top + margin;
    const loaded = turns.flatMap(({ message }, index) => message ? [index] : []);
    // Binary search for the first loaded turn that starts under the edge: the one before it is being read.
    let low = 0;
    let high = loaded.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (document.getElementById(`${targetPrefix}-${turns[loaded[middle]!]!.key}`)!.getBoundingClientRect().top <= edge) low = middle + 1;
      else high = middle;
    }
    return low < loaded.length ? turns[Math.max(0, loaded[low]! - 1)]!.key : undefined;
  }

  // A new turn is the one read by a reader at the bottom, also in a thread too short to scroll.
  useLayoutEffect(() => { if (follow.current) setReading(undefined); }, [turns.length, follow]);
  // The current marker stays in view. The rail scrolls on a desktop, its list on a phone (session-view.css).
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
