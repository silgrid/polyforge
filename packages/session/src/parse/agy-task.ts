// agy-task.ts — the headless stream-json fold for an Antigravity task. Both the controlled `type` frames and agy 1.6's
// `event` frames with nested init/step_update/result payloads are folded. A step_update's usage is a fresh step count
// (input + output); a result frame's usage is the accumulated snapshot, used only when no step usage was reported so it
// is never added twice. The final result is consumed once (a repeated frame is ignored).

import type { Frame } from './claude.ts';
import { goTrimSpace } from './gojson.ts';
import type { ExitInfo, Sink, Translator } from './supervise.ts';
import { GranularityToken, OutputText } from './supervise.ts';

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const count = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

/** The usage carried by one step_update/result frame: input + output when either is a positive count; else 0. */
export function agyUsageTotal(holder: unknown): number {
  if (!isObject(holder)) return 0;
  const usage = isObject(holder.usage) ? holder.usage : undefined;
  if (!usage) return 0;
  const input = typeof usage.input_tokens === 'number' ? count(usage.input_tokens) : count(usage.input);
  const output = typeof usage.output_tokens === 'number' ? count(usage.output_tokens) : count(usage.output);
  if (input + output > 0) return input + output;
  return typeof usage.total_tokens === 'number' ? count(usage.total_tokens) : 0;
}

export function agyEventType(record: Frame): string {
  return str(record.event) || str(record.type);
}

export function agyEventPayload(record: Frame, type: string): Frame {
  const nested = record[type];
  return isObject(nested) ? nested : record;
}

function stepText(step: Frame): string {
  let out = '';
  for (const key of ['text_delta', 'delta', 'text']) if (typeof step[key] === 'string') out += step[key];
  const response = step.agent_response;
  if (typeof response === 'string') out += response;
  else if (isObject(response)) {
    if (str(response.type) === 'text_delta' || str(response.type) === 'agent_response') {
      out += str(response.text_delta) || str(response.delta) || str(response.text);
    }
  }
  return out;
}

/** The agy headless task parser: fresh token total, final text and reported failure. */
export class AgyTaskParser {
  #tokens = 0;
  #stepUsage = false;
  #resultSeen = false;
  #resultText = '';
  #chunks = '';
  #error = '';

  tokens(): number { return this.#tokens; }

  text(): string {
    const result = goTrimSpace(this.#resultText);
    return result !== '' ? result : goTrimSpace(this.#chunks);
  }

  error(): string { return this.#error; }

  feed(line: string): void {
    const text = goTrimSpace(line);
    if (text === '' || text[0] !== '{') return;
    let value: unknown;
    try { value = JSON.parse(text); } catch { return; }
    if (!isObject(value)) return;
    const type = agyEventType(value);
    if (type === 'step_update') {
      const step = agyEventPayload(value, type);
      this.#chunks += stepText(step);
      const total = agyUsageTotal(step);
      if (total > 0) { this.#tokens += total; this.#stepUsage = true; }
      return;
    }
    if (type === 'result') {
      if (this.#resultSeen) return;
      this.#resultSeen = true;
      const result = agyEventPayload(value, type);
      const response = str(result.response) || (typeof result.result === 'string' ? result.result : '');
      if (response !== '') this.#resultText = response;
      const status = str(result.status) || str(result.subtype);
      const ok = status === '' || ['success', 'ok', 'completed', 'done'].includes(status.toLowerCase());
      if (result.is_error === true || value.is_error === true || !ok) {
        const errors = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === 'string') : [];
        this.#error = goTrimSpace(str(result.error) || str(value.error)) || goTrimSpace(response)
          || goTrimSpace(errors.join('\n')) || status || 'harness reported a failed result';
      }
      if (!this.#stepUsage) {
        const total = agyUsageTotal(result);
        if (total > 0) { this.#tokens += total; this.#stepUsage = true; }
      }
    }
  }
}

/** The supervision translator for the agy headless stream (no ACP session decoding is reused). */
export class AgyTaskTranslator implements Translator {
  readonly #sink: Sink;

  constructor(sink: Sink) { this.#sink = sink; }

  name(): string { return 'antigravity'; }

  granularity() { return GranularityToken; }

  feed(line: string): void {
    const text = goTrimSpace(line);
    if (text === '' || text[0] !== '{') return;
    let value: unknown;
    try { value = JSON.parse(text); } catch { return; }
    if (!isObject(value)) return;
    const type = agyEventType(value);
    switch (type) {
      case 'init': {
        this.#sink.alive();
        this.#sink.waitingModel();
        return;
      }
      case 'step_update': {
        const step = agyEventPayload(value, type);
        const chunk = stepText(step);
        if (chunk !== '') this.#sink.modelOutput(OutputText);
        else {
          this.#sink.alive();
          this.#sink.waitingModel();
        }
        return;
      }
      case 'result': {
        const result = agyEventPayload(value, type);
        const status = str(result.status) || str(result.subtype);
        const ok = status === '' || ['success', 'ok', 'completed', 'done'].includes(status.toLowerCase());
        const failed = result.is_error === true || value.is_error === true || !ok;
        if (failed) {
          const errors = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === 'string') : [];
          this.#sink.turnEnded(false, str(result.error) || str(result.response) || str(result.result)
            || errors.join('\n') || status || 'harness reported a failed result');
        } else this.#sink.turnEnded(true, '');
        return;
      }
      default:
        this.#sink.noise();
    }
  }

  exit(info: ExitInfo): void { this.#sink.processExit(info); }
}
