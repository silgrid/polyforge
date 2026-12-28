// The budget counts fresh tokens only, what a call newly adds to the conversation (uncached input, output, newly written
// cache): the prefix the provider serves from its cache was paid for once already.
// - claude: an assistant record's message.usage, once per message id; the final result's aggregate only when no assistant
//   usage was seen.
// - pi: a call's message_end usage is authoritative; a message_update's stands in only when message_end carried none.

import { harnessFacts, type HarnessFacts } from '@polyforge/contract';
import { trimSpace } from '@polyforge/contract/host';
import { goFits, goShapeFits, type GoKind, type GoShape } from './gojson.ts';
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

export function supportsUsage(h: string, facts: Readonly<Record<string, HarnessFacts>> = harnessFacts): boolean {
  if (h === harnessAcp || h === harnessAntigravity) return true;
  return Object.hasOwn(facts, h) && facts[h]?.features.usage === true;
}

const piUsageShape: GoShape = { input: 'int', output: 'int', cacheRead: 'int', cacheWrite: 'int' };
const piFresh = (u: Obj): number => num(u.input) + num(u.output) + num(u.cacheWrite);

// cache_read is the re-sent prefix of earlier calls: not counted.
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

/** One runner owns one parser. */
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

  /** pi includes the unflushed turn. */
  tokens(): number {
    if (this.#harness === harnessPi) return this.#total + this.#turnMax;
    if (this.#harness === harnessClaude || this.#harness === harnessAcp) return this.#total;
    if (this.#harness === harnessAntigravity) return this.#agy!.tokens();
    return 0;
  }

  /** Reported by agy only. */
  error(): string { return this.#agy?.error() ?? ''; }

  text(): string {
    switch (this.#harness) {
      case harnessPi:
        if (this.#piTurns.length > 0) return trimSpace(this.#piTurns.join('\n\n'));
        return trimSpace(this.#piDeltas);
      case harnessClaude:
        if (trimSpace(this.#claudeResult) !== '') return trimSpace(this.#claudeResult);
        return trimSpace(this.#claudeAssistant.join('\n\n'));
      case harnessAcp:
        return trimSpace(this.#acpText);
      case harnessAntigravity:
        return this.#agy!.text();
      default:
        return '';
    }
  }

  /** A malformed record is ignored. */
  feed(line: string): void {
    if (this.#agy) { this.#agy.feed(line); return; }
    const text = trimSpace(line);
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
      // A replayed cache prefix (cacheRead) is not counted.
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
        if (text !== undefined && trimSpace(text) !== '') this.#claudeAssistant.push(text);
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


// Only of an assistant message whose call did not end aborted or in error.
function piAssistantUsage(message: unknown): Obj | undefined {
  if (message === undefined) return undefined;
  if (!goShapeFits(message, { role: 'string', stopReason: 'string', usage: { struct: piUsageShape } })) return undefined;
  const m = isObject(message) ? message : {};
  if (m.role !== 'assistant' || !isObject(m.usage)) return undefined;
  if (m.stopReason === 'aborted' || m.stopReason === 'error') return undefined;
  return m.usage;
}

function messageText(message: unknown): string | undefined {
  if (message === undefined) return undefined;
  if (!goShapeFits(message, { role: 'string', content: 'raw' })) return undefined;
  const m = isObject(message) ? message : {};
  if (m.role !== 'assistant') return undefined;
  return contentText(m, 'content');
}

// undefined when there is no text.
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
