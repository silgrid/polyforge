// agy-task.ts — the controlled headless stream-json fold for an Antigravity task (`agy -p --output-format stream-json`).
// A step_update's usage is a fresh step count (input + output); a result frame's usage is the accumulated snapshot, used
// only when no step usage was reported so it is never added twice. The final result is consumed once (a repeated frame
// is ignored). Real increment/cumulative semantics remain a 0c device gap.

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
  const input = count(usage.input);
  const output = count(usage.output);
  return input + output > 0 ? input + output : 0;
}

function stepView(record: Frame): Frame {
  return isObject(record.step_update) ? record.step_update : record;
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
    const type = str(value.type);
    if (type === 'step_update') {
      const step = stepView(value);
      this.#chunks += stepText(step);
      const total = agyUsageTotal(step);
      if (total > 0) { this.#tokens += total; this.#stepUsage = true; }
      return;
    }
    if (type === 'result') {
      if (this.#resultSeen) return;
      this.#resultSeen = true;
      const result = str(value.result);
      if (result !== '') this.#resultText = result;
      const status = str(value.status) || str(value.subtype);
      if (value.is_error === true || (status !== '' && !['success', 'ok', 'completed', 'done'].includes(status))) {
        const errors = Array.isArray(value.errors) ? value.errors.filter((e): e is string => typeof e === 'string') : [];
        this.#error = goTrimSpace(result) || goTrimSpace(errors.join('\n')) || status || 'harness reported a failed result';
      }
      if (!this.#stepUsage) {
        const total = agyUsageTotal(value);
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
    switch (str(value.type)) {
      case 'init': {
        this.#sink.alive();
        this.#sink.waitingModel();
        return;
      }
      case 'step_update': {
        const step = stepView(value);
        const chunk = stepText(step);
        if (chunk !== '') this.#sink.modelOutput(OutputText);
        else {
          this.#sink.alive();
          this.#sink.waitingModel();
        }
        return;
      }
      case 'result': {
        const status = str(value.status) || str(value.subtype);
        const failed = value.is_error === true || (status !== '' && !['success', 'ok', 'completed', 'done'].includes(status));
        if (failed) this.#sink.turnEnded(false, str(value.error) || str(value.result) || status || 'harness reported a failed result');
        else this.#sink.turnEnded(true, '');
        return;
      }
      default:
        this.#sink.noise();
    }
  }

  exit(info: ExitInfo): void { this.#sink.processExit(info); }
}
