// The headless stream-json fold for an Antigravity task: the controlled `type` frames and agy 1.6's `event` frames with
// nested init/step_update/result payloads. A step_update's usage is that step's fresh count; a result frame's is the
// accumulated snapshot, used only when no step usage was reported so it is never added twice. A repeated result is
// ignored.

import type { Frame } from './claude.ts';
import { goTrimSpace } from './gojson.ts';
import type { ExitInfo, Sink, Translator } from './supervise.ts';
import { GranularityToken, OutputText } from './supervise.ts';

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const count = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

/** Input + output; total_tokens only when neither is positive. */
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

export function agyDeniedActions(holder: unknown): string[] {
  if (!isObject(holder) || !Array.isArray(holder.denied_actions)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const clean = (value: unknown): string => {
    if (typeof value !== 'string') return '';
    const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    return text.length > 160 ? `${text.slice(0, 157)}...` : text;
  };
  for (const raw of holder.denied_actions) {
    let name = typeof raw === 'string' ? clean(raw) : '';
    if (!name && isObject(raw)) {
      for (const key of ['tool', 'tool_name', 'toolName', 'name', 'action']) {
        name = clean(raw[key]);
        if (name) break;
      }
    }
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function deniedMessage(holder: unknown): string {
  const names = agyDeniedActions(holder);
  if (names.length) return `Antigravity denied actions: ${names.join(', ')}`;
  const count = isObject(holder) && Array.isArray(holder.denied_actions) ? holder.denied_actions.length : 0;
  return count > 0 ? `Antigravity denied ${count} action(s)` : '';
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
      const denied = deniedMessage(result);
      let failure = '';
      if (result.is_error === true || value.is_error === true || !ok) {
        const errors = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === 'string') : [];
        failure = goTrimSpace(str(result.error) || str(value.error)) || goTrimSpace(response)
          || goTrimSpace(errors.join('\n')) || status || 'harness reported a failed result';
      }
      if (failure !== '' || denied !== '') this.#error = [failure, denied].filter(Boolean).join('; ');
      if (!this.#stepUsage) {
        const total = agyUsageTotal(result);
        if (total > 0) { this.#tokens += total; this.#stepUsage = true; }
      }
    }
  }
}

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
        const denied = deniedMessage(result);
        const failed = result.is_error === true || value.is_error === true || !ok || denied !== '';
        if (failed) {
          const errors = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === 'string') : [];
          const failure = result.is_error === true || value.is_error === true || !ok
            ? str(result.error) || str(result.response) || str(result.result) || errors.join('\n')
              || status || 'harness reported a failed result' : '';
          this.#sink.turnEnded(false, [failure, denied].filter(Boolean).join('; '));
        } else this.#sink.turnEnded(true, '');
        return;
      }
      default:
        this.#sink.noise();
    }
  }

  exit(info: ExitInfo): void { this.#sink.processExit(info); }
}
