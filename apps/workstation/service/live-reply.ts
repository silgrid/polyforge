import { record } from './http.ts';
import type { Data } from './http.ts';

// The content indices a page takes (client/src/shared/wire.ts message_update): an event naming another changes nothing.
const maxIndex = 10_000;
const validIndex = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maxIndex;
// A place of the reply that holds no text (its thinking, a tool call): the page reads only text blocks.
const noText = { type: 'thinking', thinking: '' };

/**
 * The assistant reply streaming in a session, as its events told it: the message its `message_start` carried and the
 * text of each block so far, by content index, kept as a page keeps them (client/src/shared/wire.ts: the start's text
 * blocks, each `text_delta` added to its block, a `text_end` setting it whole). A watch that joins while it streams gets
 * it as one `message_start` (`start()`), so the page shows the reply whole and goes on with its deltas.
 */
export class LiveReply {
  private readonly message: Data;
  private readonly blocks = new Map<number, string>();

  private constructor(message: Data) {
    this.message = message;
    const { content } = message;
    if (typeof content === 'string') this.blocks.set(0, content);
    else if (Array.isArray(content)) {
      content.forEach((item, index) => {
        const block = record(item);
        if (block?.type === 'text' && typeof block.text === 'string' && index <= maxIndex) this.blocks.set(index, block.text);
      });
    }
  }

  /**
   * The reply streaming after `event`, given `reply`, the one streaming before it: an assistant `message_start` begins
   * one; its `message_end`, or the end of the run, ends it; a text delta or end changes its block. Any other event leaves it.
   */
  static follow(reply: LiveReply | undefined, event: Data): LiveReply | undefined {
    switch (event.type) {
      case 'message_start': {
        const message = record(event.message);
        return message?.role === 'assistant' ? new LiveReply(message) : reply;
      }
      case 'message_update': {
        const update = record(event.assistantMessageEvent);
        if (!reply || !update || !validIndex(update.contentIndex)) return reply;
        const index = update.contentIndex;
        if (update.type === 'text_delta' && typeof update.delta === 'string') reply.blocks.set(index, (reply.blocks.get(index) ?? '') + update.delta);
        if (update.type === 'text_end' && typeof update.content === 'string') reply.blocks.set(index, update.content);
        return reply;
      }
      case 'message_end': return record(event.message)?.role === 'assistant' ? undefined : reply;
      case 'agent_end':
      case 'agent_settled':
      case 'prompt_done': return undefined;
      default: return reply;
    }
  }

  /**
   * The reply's `message_start` as it was — its timestamp, provider and model, by which a page knows the reply and times
   * its rate, unchanged — with its content the text so far, each block at its own index and the places between holding
   * no text.
   */
  start(): Data {
    const length = Math.max(0, ...this.blocks.keys()) + (this.blocks.size ? 1 : 0);
    const content = Array.from({ length }, (_, index) => {
      const text = this.blocks.get(index);
      return text === undefined ? { ...noText } : { type: 'text', text };
    });
    return { type: 'message_start', message: { ...this.message, content } };
  }
}

/**
 * What the model writes now that shows no text — a thinking block, a call's arguments (adapters/call-progress.ts) — each
 * as its latest frame, by content index. Kept by the turn, not the reply: Claude thinks and writes a call before any text
 * of its own starts a reply (adapters/claude.ts). A watch that joins gets these after the reply so far (host.ts
 * subscribe), so the page names them at once (#328). A frame's end, the end of an assistant message or of the run clears.
 */
export class Writing {
  private readonly frames = new Map<number, Data>();

  follow(event: Data): void {
    if (event.type === 'message_update') {
      const update = record(event.assistantMessageEvent);
      if (!update || !validIndex(update.contentIndex)) return;
      if (update.type === 'thinking_start' || update.type === 'toolcall_start' || update.type === 'toolcall_delta') this.frames.set(update.contentIndex, event);
      if (update.type === 'thinking_end' || update.type === 'toolcall_end') this.frames.delete(update.contentIndex);
    } else if ((event.type === 'message_end' && record(event.message)?.role === 'assistant')
      || event.type === 'agent_end' || event.type === 'agent_settled' || event.type === 'prompt_done') this.frames.clear();
  }

  current(): Data[] {
    return [...this.frames.values()];
  }
}
