// Test doubles shared by the extension unit tests: a fake `pi` and fake contexts, no Pi needed.
import { setTimeout as delay } from 'node:timers/promises';
import type { CustomMessage, PiApi, PiContext, ToolDefinition } from '../common.ts';

export interface FakePi {
  pi: PiApi;
  tools: Map<string, ToolDefinition>;
  handlers: Map<string, ((event: unknown, ctx: PiContext) => unknown)[]>;
  messages: { message: CustomMessage; options?: { deliverAs?: string; triggerTurn?: boolean } }[];
  entries: { customType: string; data: any }[];
  notes: string[];
  /** The question cards shown, and what the user answers them in turn; undefined dismisses one. */
  cards: { method: string; title: string; options?: string[]; placeholder?: string; signal?: AbortSignal }[];
  answers: (string | undefined)[];
  /** What the fake session's isIdle() answers. */
  idle: boolean;
  ctx(sessionId?: string, cwd?: string, mode?: string): PiContext;
  emit(event: 'session_start' | 'session_shutdown', ctx: PiContext): Promise<void>;
  entriesOf(customType: string): any[];
}

export function fakePi(): FakePi {
  const fake: FakePi = {
    tools: new Map(),
    handlers: new Map(),
    messages: [],
    entries: [],
    notes: [],
    cards: [],
    answers: [],
    idle: true,
    pi: {
      registerTool: tool => { fake.tools.set(tool.name, tool); },
      on: (event, handler) => {
        fake.handlers.set(event, [...fake.handlers.get(event) ?? [], handler]);
      },
      sendMessage: (message, options) => { fake.messages.push({ message, options }); },
      appendEntry: (customType, data) => { fake.entries.push({ customType, data: structuredClone(data) }); },
      getThinkingLevel: () => 'off',
    },
    ctx: (sessionId = 'session-1', cwd = process.cwd(), mode = 'rpc') => ({
      cwd,
      mode,
      model: { provider: 'fixture', id: 'station-fixture' },
      sessionManager: { getSessionId: () => sessionId },
      isIdle: () => fake.idle,
      ui: {
        notify: message => { fake.notes.push(message); },
        async select(title, options, opts) {
          fake.cards.push({ method: 'select', title, options, signal: opts?.signal });
          return fake.answers.shift();
        },
        async input(title, placeholder, opts) {
          fake.cards.push({ method: 'input', title, placeholder, signal: opts?.signal });
          return fake.answers.shift();
        },
      },
    }),
    async emit(event, ctx) {
      for (const handler of fake.handlers.get(event) ?? []) await handler({ type: event }, ctx);
    },
    entriesOf: customType => fake.entries.filter(entry => entry.customType === customType).map(entry => entry.data),
  };
  return fake;
}

export async function pollUntil(condition: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(20);
  }
}

export { groupAlive } from '../common.ts';
