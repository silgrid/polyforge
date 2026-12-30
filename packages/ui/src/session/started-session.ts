import { HostUnavailable, randomUuid, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { BackgroundTranscript, Event, HistoryTool, Transport, TranscriptRow } from '@polyforge/contract';
import { call } from '../kit/transport.ts';
import { ownWords } from './quoted-message.ts';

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
  const { messages, tools, entryIds, hasMore, turns } = await call(transport, 'history', address);
  const byCall = new Map<string, HistoryTool>();
  for (const tool of tools) byCall.set(tool.key, { ...tool, entryId: byCall.get(tool.key)?.entryId ?? tool.entryId });
  const rows = new Map<string | undefined, TranscriptRow>([
    ...messages.map(message => [message.entryId, { kind: 'message' as const, message: message.role === 'user' ? { ...message, text: ownWords(message.text) } : message }] as const),
    ...Array.from(byCall.values(), tool => [tool.entryId, { kind: 'tool' as const, name: tool.name, args: tool.args, status: tool.status === 'unknown' && !tool.ended ? 'running' as const : tool.status }] as const)]);
  return { rows: entryIds.flatMap(id => rows.get(id) ?? []), hasMore, requestIds: [...turns ?? [], ...messages].flatMap(({ requestId }) => requestId ?? []), ...(turns?.[0] && { prompt: ownWords(turns[0].text) }) };
}
