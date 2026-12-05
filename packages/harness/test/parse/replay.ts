// replay.ts — Go: internal/polyforge/supervise/replay_test.go replaySignal (polyforge#286 dev.29 HX1).
//
// The D15 replay's mapping of a real pi session's storage records (the session JSONL, not the RPC stream) to the
// standard signals. Go keeps it test-only, and so does this port (no test seam enters product code, cut-list E-8).

import type { Sink } from '@polyforge/pf-engine/supervise';
import { OutputText } from '@polyforge/pf-engine/supervise';
import { goShapeFits, rawElements, rawMember } from '../../src/parse/gojson.ts';

const str = (v: unknown): string => typeof v === 'string' ? v : '';

/** Go replaySignal: one session-storage record to its signals; throws where Go's t.Fatalf fires. */
export function replaySignal(s: Sink, raw: string): void {
  const rec = JSON.parse(raw) as unknown;
  if (!goShapeFits(rec, { type: 'string', message: 'raw', timestamp: 'string' })) {
    throw new Error(`replay record is not valid JSON: ${raw}`);
  }
  const r = (rec ?? {}) as Record<string, unknown>;
  switch (str(r.type)) {
    case 'session': case 'model_change': case 'thinking_level_change': case 'custom_message':
      s.noise();
      return;
    case 'message': {
      const msg = r.message ?? null;
      if (!goShapeFits(msg, { role: 'string', stopReason: 'string', content: 'raw' })) {
        throw new Error(`replay message record undecodable: ${JSON.stringify(msg)}`);
      }
      const m = (msg ?? {}) as Record<string, unknown>;
      switch (str(m.role)) {
        case 'system': s.noise(); return;
        case 'user': s.alive(); s.waitingModel(); return;
        case 'assistant': {
          s.modelOutput(OutputText);
          if (m.stopReason === 'toolUse') {
            const contentText = rawMember(rawMember(raw, 'message'), 'content');
            const elements = contentText?.startsWith('[') ? rawElements(contentText) ?? [] : [];
            for (const element of elements) {
              const block = JSON.parse(element) as unknown;
              if (!goShapeFits(block, { type: 'string', id: 'string', name: 'string', arguments: 'raw' })) {
                throw new Error('replay toolCall blocks undecodable');
              }
              const b = (block ?? {}) as Record<string, unknown>;
              if (b.type === 'toolCall') s.toolStart(str(b.id), str(b.name), rawMember(element, 'arguments') ?? '');
            }
          } else if (m.stopReason === 'stop') {
            s.turnEnded(true, '');
          }
          return;
        }
        case 'toolResult': {
          if (!goShapeFits(msg, { toolCallId: 'string' })) throw new Error('toolResult record undecodable');
          s.toolEnd(str(m.toolCallId), '');
          return;
        }
        default: s.noise(); return;
      }
    }
    default:
      s.noise();
  }
}
