import type { CodexItem, CodexLimits, CodexLimitWindow } from '../codex-rpc.ts';
import { decodeAcp } from '../frame/acp.ts';
import { boundedArgs, type Frame } from './claude.ts';
import { GranularityToken, OutputText, OutputThinking, PiSubagentTool } from './supervise.ts';
import type { ExitInfo, Granularity, Sink, Translator } from './supervise.ts';

type Tokens = { totalTokens: number; inputTokens: number; cachedInputTokens: number; outputTokens: number };
type Usage = { total: Tokens; last: Tokens; modelContextWindow: number | null };
export type CodexTurnError = { message: string; codexErrorInfo?: string | Record<string, unknown> | null; additionalDetails?: string | null };
type Item = CodexItem & { text?: string; phase?: string | null };
type Turn = { id: string; rootTurnId?: string | null; status: string; error?: CodexTurnError | null };
type Params = { threadId?: string; item?: Item; itemId?: string; turn?: Turn; tokenUsage?: Usage; error?: CodexTurnError; willRetry?: boolean;
  rateLimits?: CodexLimits };

export type CodexRecord =
  | { kind: 'response'; error?: string }
  | { kind: 'request' }
  | { kind: 'event'; method: string; thread: string; agent: boolean; params: Params };

const errorStatus: Record<string, number> = { unauthorized: 401, usageLimitExceeded: 429, rateLimitExceeded: 429, serverOverloaded: 503, badRequest: 400,
  apiKeySpendLimitExceeded: 402, projectSpendLimitExceeded: 402, organizationSpendLimitExceeded: 402 };

/** What a turn's error says to the page and the watchdog. A used-up allowance that names no time to come back is one to pay for. */
export class CodexFailures {
  #windows: CodexLimitWindow[] = [];

  limits({ primary, secondary }: CodexLimits): void {
    const known = [primary, secondary].filter(window => window !== null);
    if (known.length) this.#windows = known;
  }

  read({ message, codexErrorInfo: info, additionalDetails }: CodexTurnError): { message: string; resetsAt?: number } {
    const kind = typeof info === 'string' ? info : undefined;
    const limit = kind === 'usageLimitExceeded';
    const back = Math.max(0, ...this.#windows.filter(({ usedPercent }) => usedPercent >= 100).map(({ resetsAt }) => (resetsAt ?? 0) * 1000));
    const resetsAt = limit && back > Date.now() ? back : undefined;
    const status = limit && !resetsAt ? 402 : kind ? errorStatus[kind]
      : (Object.values(info ?? {})[0] as { httpStatusCode?: number | null } | undefined)?.httpStatusCode;
    return { message: `${status ? `${status}: ` : ''}${[message, additionalDetails].filter(Boolean).join('\n')}`, ...(resetsAt && { resetsAt }) };
  }
}

/** A sub-agent is a thread of its own on the same connection; each of its turns names the main one as its root. */
export class CodexReader {
  readonly #agents = new Set<string>();
  readonly failures = new CodexFailures();
  model = '';

  read(line: string): CodexRecord | null {
    const message = decodeAcp(line);
    if (!message) return null;
    if (message.kind === 'request') return { kind: 'request' };
    if (message.kind === 'response') {
      const { thread, model } = (message.result ?? {}) as { thread?: unknown; model?: string };
      if (thread && model) this.model = model;
      return { kind: 'response', ...(message.error && { error: message.error.message }) };
    }
    const params = message.params as Params;
    const { threadId: thread = '', turn } = params;
    if (message.method === 'account/rateLimits/updated') this.failures.limits(params.rateLimits!);
    if (message.method === 'turn/started' && turn?.rootTurnId && turn.rootTurnId !== turn.id) this.#agents.add(thread);
    return { kind: 'event', method: message.method, thread, agent: this.#agents.has(thread), params };
  }
}

const spent = ({ inputTokens, cachedInputTokens, outputTokens }: Tokens) => inputTokens - cachedInputTokens + outputTokens;

export class CodexTaskParser {
  readonly #reader = new CodexReader();
  readonly #spent = new Map<string, number>();
  readonly #messages: Item[] = [];
  #partial = '';
  #error = '';

  tokens(): number { return [...this.#spent.values()].reduce((sum, tokens) => sum + tokens, 0); }

  text(): string {
    const final = this.#messages.filter(({ phase }) => phase === 'final_answer');
    return [...(final.length ? final : this.#messages).map(({ text }) => text!.trim()), this.#partial.trim()].filter(Boolean).join('\n\n');
  }

  error(): string { return this.#error; }

  feed(line: string): void {
    const record = this.#reader.read(line);
    if (record?.kind === 'response') this.#error ||= record.error ?? '';
    if (record?.kind !== 'event') return;
    const { method, thread, agent, params } = record;
    if (method === 'thread/tokenUsage/updated') this.#spent.set(thread, spent(params.tokenUsage!.total));
    if (agent) return;
    if (method === 'item/agentMessage/delta') this.#partial += (params as { delta: string }).delta;
    if (method === 'item/completed' && params.item!.type === 'agentMessage') {
      this.#messages.push(params.item!);
      this.#partial = '';
    }
    if (method === 'turn/completed' && params.turn!.status !== 'completed') {
      this.#error = params.turn!.error ? this.#reader.failures.read(params.turn!.error).message : `Codex turn ${params.turn!.status}`;
    }
  }
}

const toolArgs: Record<string, (item: Item) => unknown> = {
  commandExecution: ({ command }) => ({ command }),
  fileChange: ({ changes }) => ({ path: (changes as { path: string }[]).map(({ path }) => path).join(' ') }),
  mcpToolCall: item => item.arguments,
  dynamicToolCall: item => item.arguments,
  collabAgentToolCall: ({ prompt }) => ({ prompt }),
  webSearch: ({ query }) => ({ query }),
  imageView: ({ path }) => ({ path }),
  imageGeneration: () => ({}),
  sleep: () => ({}),
};
const outputs: Record<string, typeof OutputText> = { agentMessage: OutputText, plan: OutputText, reasoning: OutputThinking };

export class CodexTranslator implements Translator {
  readonly #sink: Sink;
  readonly #reader = new CodexReader();
  readonly #tools = new Map<string, string>();
  readonly #agents = new Set<string>();
  #idle = false;

  constructor(sink: Sink) { this.#sink = sink; }

  name(): string { return 'codex'; }

  granularity(): Granularity { return GranularityToken; }

  feed(line: string): void {
    const record = this.#reader.read(line);
    if (record?.kind === 'request') this.#sink.alive();
    else if (record?.kind === 'response' && record.error) this.#sink.errorSeen(record.error);
    else if (record?.kind !== 'event') this.#sink.noise();
    else if (record.agent) this.#agent(record.method, record.thread);
    else this.#main(record.method, record.params);
  }

  exit(info: ExitInfo): void { this.#sink.processExit(info); }

  /** A sub-agent at work counts as one tool of the main turn, its clock restarted by each thing it does. */
  #agent(method: string, thread: string): void {
    if (method === 'turn/started') this.#agents.add(thread);
    const working = this.#agents.has(thread);
    if (method === 'turn/completed') this.#agents.delete(thread);
    if (!working || this.#idle) this.#sink.alive();
    else if (this.#agents.has(thread)) this.#sink.toolStart(thread, PiSubagentTool, '');
    else {
      this.#sink.toolEnd(thread, PiSubagentTool);
      this.#sink.waitingModel();
    }
  }

  #main(method: string, { item, itemId, turn, tokenUsage, error, willRetry }: Params): void {
    const sink = this.#sink;
    switch (method) {
      case 'turn/started':
        this.#idle = false;
        sink.waitingModel();
        return;
      case 'turn/completed':
        this.#idle = true;
        this.#drop();
        for (const thread of this.#agents) sink.toolEnd(thread, PiSubagentTool);
        if (turn!.status === 'failed') sink.turnEnded(false, this.#reader.failures.read(turn!.error!).message);
        else sink.turnEnded(true, '');
        return;
      case 'error':
        if (willRetry) sink.waitingModel();
        sink.errorSeen(this.#reader.failures.read(error!).message);
        return;
      // Codex reports a model call's usage once the tools it called have answered: one still open runs in the background.
      case 'thread/tokenUsage/updated':
        sink.contextWindow(this.#reader.model, tokenUsage!.modelContextWindow ?? 0);
        if (this.#drop()) sink.waitingModel();
        else sink.alive();
        return;
      case 'item/started': {
        const { type, id } = item!;
        if (outputs[type]) sink.modelOutput(outputs[type]);
        else if (toolArgs[type]) {
          this.#tools.set(id, type);
          sink.toolStart(id, type, boundedArgs(JSON.stringify(toolArgs[type](item!)) ?? ''));
        } else sink.alive();
        return;
      }
      case 'item/completed': {
        const { type, id } = item!;
        if (outputs[type]) sink.modelOutput(outputs[type]);
        else if (this.#tools.delete(id)) {
          sink.toolEnd(id, type);
          sink.waitingModel();
        } else sink.alive();
        return;
      }
      case 'item/agentMessage/delta': case 'item/plan/delta':
        sink.modelOutput(OutputText);
        return;
      case 'item/reasoning/textDelta': case 'item/reasoning/summaryTextDelta':
        sink.modelOutput(OutputThinking);
        return;
      case 'item/commandExecution/outputDelta': case 'item/mcpToolCall/progress':
        if (this.#tools.has(itemId!)) sink.toolActive(itemId!);
        else sink.noise();
        return;
      default:
        sink.noise();
    }
  }

  #drop(): boolean {
    const open = [...this.#tools];
    this.#tools.clear();
    for (const [id, type] of open) this.#sink.toolEnd(id, type);
    return open.length > 0;
  }
}
