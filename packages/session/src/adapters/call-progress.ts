export const callProgressMs = 250;

type Frame = Record<string, unknown>;
type Call = { id?: string; toolName: string; bytes: number; sentAt: number };

const update = (assistantMessageEvent: Frame): Frame => ({ type: 'message_update', assistantMessageEvent });

export class CallProgress {
  private readonly calls = new Map<number, Call>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  start(contentIndex: number, toolName: string, id?: string): Frame {
    this.calls.set(contentIndex, { ...(id ? { id } : {}), toolName, bytes: 0, sentAt: this.now() });
    return update({ type: 'toolcall_start', contentIndex, ...(id ? { id } : {}), toolName });
  }

  delta(contentIndex: number, text: string): Frame | undefined {
    const call = this.calls.get(contentIndex);
    if (!call) return;
    call.bytes += Buffer.byteLength(text);
    const now = this.now();
    if (now - call.sentAt < callProgressMs) return;
    call.sentAt = now;
    return update({ type: 'toolcall_delta', contentIndex, ...(call.id ? { id: call.id } : {}), toolName: call.toolName, bytes: call.bytes });
  }

  end(contentIndex: number): Frame | undefined {
    const call = this.calls.get(contentIndex);
    if (!call) return;
    this.calls.delete(contentIndex);
    return update({ type: 'toolcall_end', contentIndex, ...(call.id ? { id: call.id } : {}), toolName: call.toolName });
  }

  clear(): Frame[] {
    return [...this.calls.keys()].flatMap((index): Frame[] => { const frame = this.end(index); return frame ? [frame] : []; });
  }
}
