// usage.ts — the token-usage accumulator and text capture of a one-shot task's harness stream. The budget counts FRESH tokens
// only — what a call newly adds to the conversation (uncached input, output, newly written cache); the re-sent prefix
// the provider serves from its cache was paid for once already.
//
//   - claude (stream-json): an assistant record's message.usage, counted once per message id; the final result's
//     aggregate usage only when no assistant usage was seen.
//   - pi: a call's message_end message.usage is authoritative; a message_update's top-level usage stands in only when
//     the call's message_end carried none. The fresh part is added at the message/turn boundary.
//
// Tokens are numbers (Go int64; exact up to 2^53).

import { harnessFacts, type HarnessFacts } from '@polyforge/contract';
import { goFits, goShapeFits, goTrimSpace, type GoKind, type GoShape } from './gojson.ts';
import { decodeAcp } from '../frame/acp.ts';
import { acpContentText, acpResultUsage, acpUpdateOf } from './acp.ts';
import { AgyTaskParser } from './agy-task.ts';

const harnessPi = 'pi';
const harnessClaude = 'claude';
const harnessAcp = 'acp';
const harnessAntigravity = 'antigravity';

type Obj = Record<string, unknown>;
const num = (value: unknown): number => typeof value === 'number' ? value : 0;
const str = (value: unknown): string => typeof value === 'string' ? value : '';

/** Go SupportsUsage: whether a harness reports token usage on its streamed output. */
export function supportsUsage(h: string, facts: Readonly<Record<string, HarnessFacts>> = harnessFacts): boolean {
  if (h === harnessAcp || h === harnessAntigravity) return true;
  return Object.hasOwn(facts, h) && facts[h]?.features.usage === true;
}

// Go piUsage: pi reports the per-call components; the fresh part is uncached input, output and newly written cache.
const piUsageShape: GoShape = { input: 'int', output: 'int', cacheRead: 'int', cacheWrite: 'int' };
const piFresh = (u: Obj): number => num(u.input) + num(u.output) + num(u.cacheWrite);

// Go claudeUsage: cache_creation is fresh work; cache_read is the re-sent prefix of earlier calls.
const claudeUsageShape: GoShape = {
  input_tokens: 'int', output_tokens: 'int', cache_creation_input_tokens: 'int', cache_read_input_tokens: 'int',
};
const claudeFresh = (u: Obj): number => num(u.input_tokens) + num(u.output_tokens) + num(u.cache_creation_input_tokens);

const piTaskRecordShape: GoShape = {
  type: 'string', usage: { struct: piUsageShape }, assistantMessageEvent: { struct: { type: 'string', delta: 'string' } },
  message: 'raw',
};
const claudeTaskRecordShape: GoShape = { type: 'string', usage: { struct: claudeUsageShape }, message: 'raw', result: 'string' };
const claudeMessageShape: GoShape = { id: 'string', role: 'string', content: 'raw', usage: { struct: claudeUsageShape } };
const textBlocks: GoKind = { slice: { struct: { type: 'string', text: 'string' } } };

const isObject = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Go StreamParser: one harness stdout record at a time; one runner owns one parser. */
export class StreamParser {
  readonly #harness: string;
  #total = 0; // flushed turns (pi) / accumulated messages (claude)
  #turnMax = 0; // pi's current message's largest fresh per-call count
  #claudeUsage = false; // an assistant usage was seen (the result aggregate is then skipped)
  readonly #claudeSeen = new Set<string>(); // claude assistant message ids whose usage was already counted
  readonly #claudeAssistant: string[] = []; // assistant message texts, in order
  #claudeResult = ''; // the final result text (authoritative when non-empty)
  readonly #piTurns: string[] = [];
  #piDeltas = ''; // fallback when no message_end text arrives
  #acpText = '';
  #agy: AgyTaskParser | undefined;

  constructor(harness: string) {
    if (harness !== harnessPi && harness !== harnessClaude && harness !== harnessAcp && harness !== harnessAntigravity) throw new Error(`Unsupported usage protocol: ${harness}`);
    if (harness === harnessAntigravity) this.#agy = new AgyTaskParser();
    this.#harness = harness;
  }

  /** The usage seen so far (pi includes the unflushed turn). */
  tokens(): number {
    if (this.#harness === harnessPi) return this.#total + this.#turnMax;
    if (this.#harness === harnessClaude || this.#harness === harnessAcp) return this.#total;
    if (this.#harness === harnessAntigravity) return this.#agy!.tokens();
    return 0;
  }

  /** The harness's reported failure (agy headless result); empty for the other protocols. */
  error(): string { return this.#agy?.error() ?? ''; }

  /** The captured assistant text so far. */
  text(): string {
    switch (this.#harness) {
      case harnessPi:
        if (this.#piTurns.length > 0) return goTrimSpace(this.#piTurns.join('\n\n'));
        return goTrimSpace(this.#piDeltas);
      case harnessClaude:
        if (goTrimSpace(this.#claudeResult) !== '') return goTrimSpace(this.#claudeResult);
        return goTrimSpace(this.#claudeAssistant.join('\n\n'));
      case harnessAcp:
        return goTrimSpace(this.#acpText);
      case harnessAntigravity:
        return this.#agy!.text();
      default:
        return '';
    }
  }

  /** Consumes one JSONL record (a malformed one is ignored). */
  feed(line: string): void {
    if (this.#agy) { this.#agy.feed(line); return; }
    const text = goTrimSpace(line);
    if (text === '' || text[0] !== '{') return;
    let rec: unknown;
    try { rec = JSON.parse(text); } catch { return; }
    switch (this.#harness) {
      case harnessPi: this.#feedPi(rec); return;
      case harnessClaude: this.#feedClaude(rec); return;
      case harnessAcp: this.#feedAcp(text); return;
      default: return;
    }
  }

  #feedAcp(line: string): void {
    const message = decodeAcp(line);
    if (!message) return;
    if (message.kind === 'notification') {
      const update = acpUpdateOf(message);
      if (update?.type === 'agent_message_chunk') this.#acpText += acpContentText(update.update.content);
      return;
    }
    if (message.kind === 'response' && !message.error) {
      const usage = acpResultUsage(message.result);
      // The fresh part is uncached input, output and newly written cache; replayed cache prefixes are not counted.
      if (usage) this.#total += usage.input + usage.output + usage.cacheWrite;
    }
  }

  #feedPi(value: unknown): void {
    if (!isObject(value) || !goShapeFits(value, piTaskRecordShape)) return;
    switch (value.type) {
      case 'turn_start':
        this.#flushPiTurn();
        break;
      case 'message_update': {
        if (isObject(value.usage)) {
          const n = piFresh(value.usage);
          if (n > this.#turnMax) this.#turnMax = n;
        }
        const event = isObject(value.assistantMessageEvent) ? value.assistantMessageEvent : {};
        if (event.type === 'text_delta') this.#piDeltas += str(event.delta);
        break;
      }
      case 'message_end': {
        const text = messageText(value.message);
        if (text !== undefined) this.#piTurns.push(text);
        // the finished call's own usage is authoritative: it replaces an in-flight message_update value
        const usage = piAssistantUsage(value.message);
        if (usage !== undefined) this.#turnMax = piFresh(usage);
        this.#flushPiTurn();
        break;
      }
      case 'turn_end': case 'agent_end':
        this.#flushPiTurn();
        break;
    }
  }

  #flushPiTurn(): void {
    this.#total += this.#turnMax;
    this.#turnMax = 0;
  }

  #feedClaude(value: unknown): void {
    if (!isObject(value) || !goShapeFits(value, claudeTaskRecordShape)) return;
    switch (value.type) {
      case 'assistant': {
        if (!Object.hasOwn(value, 'message')) return;
        const msg = value.message;
        if (!goShapeFits(msg, claudeMessageShape)) return;
        const m = isObject(msg) ? msg : {};
        // One API message is emitted as several content-block records, each repeating the SAME usage; count it once
        // per message id.
        const id = str(m.id);
        if (isObject(m.usage) && (id === '' || !this.#claudeSeen.has(id))) {
          this.#total += claudeFresh(m.usage);
          this.#claudeUsage = true;
          if (id !== '') this.#claudeSeen.add(id);
        }
        const text = contentText(m, 'content');
        if (text !== undefined && goTrimSpace(text) !== '') this.#claudeAssistant.push(text);
        return;
      }
      case 'result':
        if (str(value.result) !== '') this.#claudeResult = str(value.result);
        if (isObject(value.usage) && !this.#claudeUsage) {
          this.#total += claudeFresh(value.usage);
          this.#claudeUsage = true;
        }
    }
  }
}


// Go piAssistantUsage: a finished assistant message's usage when it is a valid call record — an assistant message
// whose call did not end aborted or in error.
function piAssistantUsage(message: unknown): Obj | undefined {
  if (message === undefined) return undefined;
  if (!goShapeFits(message, { role: 'string', stopReason: 'string', usage: { struct: piUsageShape } })) return undefined;
  const m = isObject(message) ? message : {};
  if (m.role !== 'assistant' || !isObject(m.usage)) return undefined;
  if (m.stopReason === 'aborted' || m.stopReason === 'error') return undefined;
  return m.usage;
}

// Go messageText: the concatenated text blocks of an assistant message object; undefined when it carries none.
function messageText(message: unknown): string | undefined {
  if (message === undefined) return undefined;
  if (!goShapeFits(message, { role: 'string', content: 'raw' })) return undefined;
  const m = isObject(message) ? message : {};
  if (m.role !== 'assistant') return undefined;
  return contentText(m, 'content');
}

// Go contentText: the text blocks of a content array (or a plain string content); undefined when there are none.
function contentText(holder: Obj, key: string): string | undefined {
  if (!Object.hasOwn(holder, key)) return undefined;
  const content = holder[key];
  if (typeof content === 'string') return content;
  if (!goFits(content, textBlocks) || !Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && str(block.text) !== '') texts.push(str(block.text));
  }
  return texts.length > 0 ? texts.join('\n') : undefined;
}
