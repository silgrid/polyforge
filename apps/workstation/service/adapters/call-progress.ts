// The part of a reply that shows no text while the model writes it: a thinking block, and a tool call whose arguments are
// still being written (a long Write or Bash can take half a minute). Both adapters report them as Pi's RPC names them
// (message_update thinking_start/thinking_end, toolcall_start/toolcall_delta/toolcall_end), so the page shows what the
// model is at instead of a bare 「正在处理」 (packages/contract/src/wire/client/wire.ts `activity`). A call's arguments go out as their
// size only, at most one frame per call each callProgressMs: a frame stays the same size however long they grow, and a
// long call fills neither the stream nor the host's event journal (host.ts journalEvents).

/** The shortest time between two size frames of one call's arguments. */
export const callProgressMs = 250;

type Frame = Record<string, unknown>;
type Call = { id?: string; toolName: string; bytes: number; sentAt: number };

const update = (assistantMessageEvent: Frame): Frame => ({ type: 'message_update', assistantMessageEvent });

/** The calls of one reply whose arguments are being written, by content index. */
export class CallProgress {
  private readonly calls = new Map<number, Call>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** A call starts being written: its frame, with its name (and its id when the harness has one). */
  start(contentIndex: number, toolName: string, id?: string): Frame {
    this.calls.set(contentIndex, { ...(id ? { id } : {}), toolName, bytes: 0, sentAt: this.now() });
    return update({ type: 'toolcall_start', contentIndex, ...(id ? { id } : {}), toolName });
  }

  /** More of a call's arguments: a frame with their size so far, unless the last one went out less than callProgressMs ago. */
  delta(contentIndex: number, text: string): Frame | undefined {
    const call = this.calls.get(contentIndex);
    if (!call) return;
    call.bytes += Buffer.byteLength(text);
    const now = this.now();
    if (now - call.sentAt < callProgressMs) return;
    call.sentAt = now;
    return update({ type: 'toolcall_delta', contentIndex, ...(call.id ? { id: call.id } : {}), toolName: call.toolName, bytes: call.bytes });
  }

  /** A call's arguments are whole: its last frame, without them (the call's own start carries them). */
  end(contentIndex: number): Frame | undefined {
    const call = this.calls.get(contentIndex);
    if (!call) return;
    this.calls.delete(contentIndex);
    return update({ type: 'toolcall_end', contentIndex, ...(call.id ? { id: call.id } : {}), toolName: call.toolName });
  }

  /** The reply ended or another began: an end frame for each call still open. */
  clear(): Frame[] {
    return [...this.calls.keys()].flatMap((index): Frame[] => { const frame = this.end(index); return frame ? [frame] : []; });
  }
}
