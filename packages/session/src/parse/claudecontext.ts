import type { Frame } from './claude.ts';

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost?: number;
}

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const record = (value: unknown): Frame => isObject(value) ? value : {};
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const usageParts = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];

function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 256 && value.trim() && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

export function claudeReportedModel(value: unknown): string | undefined {
  const reported = label(value);
  return reported === undefined || reported === '<synthetic>' ? undefined : reported;
}

export class ClaudeContextUsage {
  usedTokens: number | undefined;
  contextWindow: number | undefined;
  totals: UsageTotals | undefined;
  #step: { id?: string; parts: Record<string, number> } = { parts: {} };

  constructor() {
    this.usedTokens = undefined;
    this.contextWindow = undefined;
    this.totals = undefined;
  }

  reportUsage(usage: unknown, message?: unknown): void {
    const parts = record(usage);
    if (!usageParts.some(key => { const part = parts[key]; return count(part) && part > 0; })) return;
    if (message !== undefined) {
      const id = record(message).id;
      if (typeof id !== 'string' || !id || id !== this.#step.id) this.#step = { id: typeof id === 'string' && id ? id : undefined, parts: {} };
    }
    for (const key of usageParts) {
      const part = parts[key];
      if (count(part)) this.#step.parts[key] = key === 'output_tokens' ? Math.max(this.#step.parts[key] ?? 0, part) : part;
    }
    const counted = Object.values(this.#step.parts);
    if (counted.length) this.usedTokens = counted.reduce((sum, part) => sum + part, 0);
  }

  reportContextWindow(modelUsage: unknown, model: string | undefined): void {
    const models = record(modelUsage);
    const names = Object.keys(models);
    const entry = record(model && Object.hasOwn(models, model) ? models[model] : names.length === 1 ? models[names[0]!] : undefined);
    if (count(entry.contextWindow) && entry.contextWindow > 0) this.contextWindow = entry.contextWindow;
  }

  reportTotals(result: Frame): void {
    const sums = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const value of Object.values(record(result.modelUsage))) {
      const entry = record(value);
      const add = (part: unknown) => count(part) ? part : 0;
      sums.input += add(entry.inputTokens);
      sums.output += add(entry.outputTokens);
      sums.cacheRead += add(entry.cacheReadInputTokens);
      sums.cacheWrite += add(entry.cacheCreationInputTokens);
    }
    const cost = result.total_cost_usd;
    const priced = typeof cost === 'number' && Number.isFinite(cost) && cost > 0;
    if (!sums.input && !sums.output && !sums.cacheRead && !sums.cacheWrite && !priced) return;
    this.totals = { ...sums, ...(priced ? { cost } : {}) };
  }

  reportApiUsage(apiUsage: unknown): void {
    const api = usageParts.map(key => record(apiUsage)[key]).filter(count);
    if (api.length) this.usedTokens = api.reduce((sum, part) => sum + part, 0);
  }
}
