import { HostUnavailable, randomUuid, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { BackgroundTranscript, Event, HistoryTool, Message, Session, Transport, TranscriptRow } from '@polyforge/contract';
import { call } from '../kit/transport.ts';
import { heirOf, latestStretchOf } from './model/session-groups.ts';
import { parseNotice, resultNotice } from './notice-card.ts';
import { ownWords } from './quoted-message.ts';
import type { ActivityOf } from './session-activity.ts';

type Address = { key: string; id: string };
export type SessionTranscript = BackgroundTranscript & { prompt?: string; requestIds?: string[] };

export function watchSession(transport: Transport, address: Address, onEvent: (event: Event) => void) {
  const watch = randomUuid(), { promise: ready, resolve, reject } = Promise.withResolvers<void>();
  ready.catch(() => undefined);
  const lost = (text: string) => { reject(new HostUnavailable(text)); onEvent({ type: 'lost', text }); };
  const off = transport.onEvent(packet => {
    if (packet.watch !== watch) return;
    if (packet.event.type === 'lost') return lost(packet.event.text);
    if (packet.event.type === 'connected') resolve();
    onEvent(packet.event);
  });
  void call(transport, 'watch', { ...address, watch }).catch(failure => lost(failure.message));
  return { watch, ready, close() {
    off();
    void call(transport, 'unwatch', { key: address.key, watch }).catch(() => undefined);
  } };
}

const withoutQueuePromise = (reason: string) => reason.replace(/；[^；]*自动发送。$/u, '。');

export async function tellSession(transport: Transport, address: Address, text: string, requestId: string, retry?: true) {
  const { watch, ready, close } = watchSession(transport, address, () => undefined);
  const running = async () => (await call(transport, 'status', address)).running;
  const send = (steer: boolean) => call(transport, 'send', { ...address, watch, text, requestId, ...(retry && { retry }), ...(steer && { delivery: 'steer' as const }) });
  try {
    await ready;
    await send(await running()).catch(async failure => {
      if (!(failure instanceof TurnRefused) || await running()) throw failure;
      await send(false);
    });
  } catch (failure) {
    throw failure instanceof TurnRefused ? new WriteRefused(withoutQueuePromise(failure.message)) : failure;
  } finally { close(); }
}

export async function readSession(transport: Transport, address: Address): Promise<SessionTranscript> {
  const { lastReply, messages, tools, entryIds, hasMore, turns } = await call(transport, 'history', address);
  const byCall = new Map<string, HistoryTool>();
  for (const tool of tools) byCall.set(tool.key, { ...tool, entryId: byCall.get(tool.key)?.entryId ?? tool.entryId });
  const rows = new Map<string | undefined, TranscriptRow>([
    ...messages.map(message => [message.entryId, { kind: 'message' as const, message: message.role === 'user' ? { ...message, text: ownWords(message.text) } : message }] as const),
    ...Array.from(byCall.values(), tool => [tool.entryId, { kind: 'tool' as const, name: tool.name, args: tool.args, status: tool.status === 'unknown' && !tool.ended ? 'running' as const : tool.status }] as const)]);
  return { lastReply, rows: entryIds.flatMap(id => rows.get(id) ?? []), hasMore, requestIds: [...turns ?? [], ...messages].flatMap(({ requestId }) => requestId ?? []), ...(turns?.[0] && { prompt: ownWords(turns[0].text) }) };
}

export const startedStates = { awaiting: '待答复', running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止', ended: '已结束', archived: '已归档' } as const;
export type StartedCard = { row: Session; at?: number; state: keyof typeof startedStates; conclusion?: string };
export const atWork = ({ state }: StartedCard) => state === 'awaiting' || state === 'running';
export const cardKey = ({ row }: StartedCard) => `started:${row.id}`;

export const startedTitles = (id: string, sessions: readonly Session[]): ReadonlyMap<string, string> =>
  new Map(sessions.flatMap(row => row.startedBy === id ? [[row.id, row.title]] : []));

export function startedCards(id: string, sessions: readonly Session[], titles: ReadonlyMap<string, string>, messages: readonly Message[], activityOf: ActivityOf): StartedCard[] {
  const stretches = sessions.filter(row => latestStretchOf(sessions, row).id === id);
  const began = stretches.length ? Math.min(...stretches.map(row => row.createdAt!)) : 0;
  const letters = new Map(messages.flatMap(message => {
    const letter = resultNotice(message, titles);
    return letter ? [[heirOf(sessions, letter.session!), letter] as const] : [];
  }));
  return [...Map.groupBy(sessions.filter(row => titles.has(row.id)), row => heirOf(sessions, row.id))].flatMap(([latest, line]) => {
    const row = line.find(({ id }) => id === latest);
    if (!row) return [];
    const at = Math.min(...line.map(({ createdAt }) => createdAt!)), activity = activityOf(latest), letter = letters.get(latest);
    const working = activity === 'awaiting' ? 'awaiting' : activity === 'running' || activity === 'background' ? 'running' : undefined;
    const parsed = !working && letter ? parseNotice(letter.text) : undefined;
    const result = parsed?.kind === 'agent' ? parsed : undefined;
    const current = result && letter!.timestamp! >= row.lastMessageAt! ? result : undefined;
    return [{ row, ...(at >= began && { at }), ...(result?.more && { conclusion: result.more }),
      state: row.archived ? 'archived' : working ?? current?.status ?? 'ended' }];
  });
}

export function placeStarted<Row extends { timestamp?: number }>(rows: readonly Row[], cards: readonly StartedCard[], hasMore: boolean, rowOf: (card: StartedCard) => Row): Row[] {
  const placed = new Map<number, Row[]>();
  for (const card of cards.filter(({ at }) => at !== undefined).sort((a, b) => a.at! - b.at!)) {
    const later = rows.findIndex(({ timestamp }) => timestamp !== undefined && timestamp > card.at!);
    let place = later < 0 ? rows.length : later;
    if (!rows.slice(0, place).some(({ timestamp }) => timestamp !== undefined)) {
      if (hasMore) continue;
      place = 0;
    }
    placed.set(place, [...placed.get(place) ?? [], rowOf(card)]);
  }
  return [...rows, undefined].flatMap((row, at) => [...placed.get(at) ?? [], ...(row ? [row] : [])]);
}
