import { HostUnavailable, randomUuid, readLetter, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { BackgroundTranscript, Event, HistoryNotice, HistoryTool, Message, Session, Transport, TranscriptRow } from '@polyforge/contract';
import { call } from '../kit/transport.ts';
import { ownWords } from './quoted-message.ts';

type Address = { key: string; id: string };
/** `prompt`: what it was first asked, `requests`: what it was sent; both also when that is further back than the rows go. */
export type SessionTranscript = BackgroundTranscript & { prompt?: string; requests?: string[] };

/** Events of a session that is not the one open. All watches of a page share one connection to the host. */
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

/** `again`: whether the host had the same request before is not known. */
export async function tellSession(transport: Transport, address: Address, text: string, requestId: string, again?: true) {
  const { watch, ready, close } = watchSession(transport, address, () => undefined);
  const running = async () => (await call(transport, 'status', address)).running;
  const send = (steer: boolean) => call(transport, 'send', { ...address, watch, text, requestId, ...(again && { retry: again }), ...(steer && { delivery: 'steer' as const }) });
  try {
    await ready;
    await send(await running()).catch(async failure => {
      if (!(failure instanceof TurnRefused) || await running()) throw failure;
      await send(false);
    });
  } catch (failure) {
    // These are worded for the queue of the session that is open; nothing goes by itself here.
    throw failure instanceof TurnRefused ? new WriteRefused(failure.message.replace(/；[^；]*自动发送。$/u, '。')) : failure;
  } finally { close(); }
}

export async function readSession(transport: Transport, address: Address): Promise<SessionTranscript> {
  const { messages, tools, entryIds, hasMore, turns } = await call(transport, 'history', address);
  const calls = new Map<string, HistoryTool>(); // One call is an entry where it began and one where it ended.
  for (const tool of tools) calls.set(tool.key, { ...tool, entryId: calls.get(tool.key)?.entryId ?? tool.entryId });
  const rows = new Map<string | undefined, TranscriptRow>([
    ...messages.map(message => [message.entryId, { kind: 'message' as const, message: message.role === 'user' ? { ...message, text: ownWords(message.text) } : message }] as const),
    ...Array.from(calls.values(), tool => [tool.entryId, { kind: 'tool' as const, name: tool.name, args: tool.args, status: tool.status === 'unknown' && !tool.ended ? 'running' as const : tool.status }] as const)]);
  return { rows: entryIds.flatMap(id => rows.get(id) ?? []), hasMore, requests: [...turns ?? [], ...messages].flatMap(({ requestId }) => requestId ?? []), ...(turns?.[0] && { prompt: ownWords(turns[0].text) }) };
}

export type StartedNotice = HistoryNotice & { session?: string };
/** The words are packages/messaging/src/hand-back.ts's and the model chain's. */
const cutShort = /^(?:(被停止了，没做完。)|出错停下了：|主机中途退出，没做完。|会话已归档，没做完。|几个模型都用不了：|[^\n：]+：[^]*\n没有换模型：)/;

/** The conclusion a session among `started` handed back, as the notice its harness's own sub-agent would leave. */
export function resultNotice({ role, text, entryId, requestId, timestamp }: Message, started: ReadonlyMap<string, string>): StartedNotice | undefined {
  const letter = role === 'user' ? readLetter(text) : undefined;
  const id = letter?.id.startsWith('result:') ? letter.from.replace(/^session:|@localhost$/gu, '') : '', title = started.get(id);
  if (!letter || title === undefined) return;
  const cuts = letter.text.split(/^第 \d+ 件：/mu).flatMap(part => { const cut = cutShort.exec(part); return cut ? [cut] : []; });
  const status = !cuts.length ? 'completed' : cuts.some(cut => !cut[1]) ? 'failed' : 'stopped';
  return { entryId: entryId ?? requestId ?? letter.id, source: 'subagent', session: id, timestamp, text: `Background agent \`${id}\` ${status}: ${title.replace(/\s+/gu, ' ')}\n\n${letter.text}` };
}

/** Ids and titles of the sessions this one started, the archived ones too. */
export const startedTitles = (sessions: readonly Session[], id: string): [string, string][] =>
  sessions.flatMap(row => row.startedBy === id ? [[row.id, row.title]] : []);
