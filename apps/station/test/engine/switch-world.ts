import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { Harness } from '@polyforge/session/host';
import { pageFailure } from '../../src/faces/http.ts';
import { sessionPages } from '../../src/faces/sessions.ts';
import { createRequestIds } from '../../src/request-ids.ts';
import { owner } from '../../src/services.ts';
import { agentWorld } from './agent-world.ts';
import { letterWorld } from './letter-world.ts';

export type Answer = { status: number; value: Record<string, unknown> };

/** A host asked the way a page asks it, its harnesses' own records under a home of its own. */
export async function switchWorld(t: TestContext, options?: Parameters<typeof agentWorld>[1]) {
  const w = await letterWorld(t, options), home = process.env.HOME;
  process.env.HOME = w.root;
  t.after(() => { process.env.HOME = home; });
  let requests = createRequestIds();
  const store = () => w.services.sessions.store, row = (id: string) => store().sessions.get(id)!;
  async function page(method: string, path: string, { id, query = '', body, sendId, ...params }: Record<string, any>): Promise<Answer> {
    let answer: Answer = { status: 0, value: {} };
    const { pages } = sessionPages({ sessions: w.services.sessions, events: {}, readHost: ({ id }: { id: string }) => w.services.sessions.hosts.get(id) } as never);
    const res = { status: 0, writeHead(status: number) { this.status = status; return this; }, setHeader() {}, getHeader() {}, end(text: string) { answer = { status: this.status, value: JSON.parse(text) }; } };
    const call = { operation: { method, path }, principal: owner, params: { id, ...params }, verify() {}, admitWrite() {}, url: new URL(`http://host/${query}`), res,
      req: Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { headers: { 'content-type': 'application/json', ...(sendId && { 'idempotency-key': sendId }) } }) } as never;
    await requests.run(sendId && `${path} ${id} ${sendId}`, res as never, async () => { await pages[`${method} ${path}` as keyof typeof pages]!(call); }, pageFailure)
      .catch(error => { answer = pageFailure(error) as Answer; });
    return answer;
  }
  const command = (id: string, body: object, sendId?: string) => page('POST', '/api/agent/{id}', { id, body, sendId });
  return { ...w,
    get services() { return w.services; },
    async restart(...given: Parameters<typeof w.restart>) { requests = createRequestIds(); return w.restart(...given); },
    store, row, page, command,
    send: (id: string, message: string, harness?: Harness, more: object = {}, sendId?: string) => command(id, { type: 'prompt', message, ...(harness && { harness }), ...more }, sendId),
    /** The change is expected to come about; gives the new address. */
    async switched(id: string, message: string, harness: Harness, more?: object, sendId?: string): Promise<string> {
      const { status, value } = await this.send(id, message, harness, more, sendId);
      assert.equal(status, 200, JSON.stringify(value));
      assert.equal(value.harness, harness);
      return value.sessionId as string;
    },
    /** One round, answered. */
    async round(id: string, text: string, answer: string) {
      await w.services.sessions.resume(owner, { id });
      await w.services.sessions.deliver(owner, { id, text });
      w.latest(id).say(answer);
      w.latest(id).settle();
    },
    heard: (id: string, words: RegExp) => w.eventually(() => assert.match(w.latest(id)?.prompts.at(-1) ?? '', words)),
    listed: () => w.services.sessions.rows(owner).sessions,
  };
}
