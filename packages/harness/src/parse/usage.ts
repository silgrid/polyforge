// usage.ts — Go: internal/polyforge/task/usage.go (polyforge#286 dev.29 HX1, F12; cut-list M1).
//
// The token-usage accumulator and text capture of a one-shot task's harness stream. The budget counts FRESH tokens
// only — what a call newly adds to the conversation (uncached input, output, newly written cache); the re-sent prefix
// the provider serves from its cache was paid for once already.
//
//   - claude (stream-json): an assistant record's message.usage, counted once per message id; the final result's
//     aggregate usage only when no assistant usage was seen.
//   - pi: a call's message_end message.usage is authoritative; a message_update's top-level usage stands in only when
//     the call's message_end carried none. The fresh part is added at the message/turn boundary.
//
// Tokens are numbers (Go int64; exact up to 2^53).

/** Go SupportsUsage: whether a harness reports token usage on its streamed output (pi and claude do). */
export function supportsUsage(h: string): boolean {
  void h;
  throw new Error('unimplemented: supportsUsage');
}

/** Go StreamParser: one harness stdout record at a time; one runner owns one parser. */
export class StreamParser {
  constructor(harness: string) {
    void harness;
    throw new Error('unimplemented: StreamParser');
  }

  /** The usage seen so far (pi includes the unflushed turn). */
  tokens(): number {
    throw new Error('unimplemented: StreamParser.tokens');
  }

  /** The captured assistant text so far. */
  text(): string {
    throw new Error('unimplemented: StreamParser.text');
  }

  /** Consumes one JSONL record (a malformed one is ignored). */
  feed(line: string): void {
    void line;
    throw new Error('unimplemented: StreamParser.feed');
  }
}

/** Go NewStreamParser. */
export function newStreamParser(harness: string): StreamParser {
  void harness;
  throw new Error('unimplemented: newStreamParser');
}
