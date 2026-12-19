import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AihubClient, type HubAnswer, type HubExchange } from '@polyforge/hub';
import { answerErrorOf, type EngineResponse } from '@polyforge/contract/host';
import { Guard, Slots } from '../../src/guard/index.ts';
import { runTools } from '../../src/tools/index.ts';
import { productionSteps, calls } from '../../src/step/stepcall.ts';
import { HubVerbs } from '../../src/step/ops.ts';

export const T = { timeout: 60_000 };
/** One exchange the fake AIHub saw. */
export interface HubCall {
  signed: boolean;
  method: string;
  /** the request target (path and query) */
  path: string;
  body: string;
}

/** The fake AIHub's answer to one exchange: a JSON text (200), {status, body}, or a throw (a transport failure). */
export type HubHandler = (c: HubCall) => string | { status: number; body: string };

/** An AihubClient whose exchanges the test answers (a recorded list of calls; handler swappable). */
export class FakeHub {
  calls: HubCall[] = [];
  handler: HubHandler = () => '{}';
  readonly client: AihubClient;
  constructor() {
    this.client = new AihubClient('http://aihub.test', 'hub-key', {
      transport: {
        send: async (x: HubExchange): Promise<HubAnswer> => {
          const c: HubCall = { signed: x.headers.some(h => /signature/i.test(h)), method: x.method, path: Buffer.from(x.requestURI, 'latin1').toString('utf8'), body: x.body?.toString('utf8') ?? '' };
          this.calls.push(c);
          const a = this.handler(c);
          const { status, body } = typeof a === 'string' ? { status: 200, body: a } : a;
          return { status, headers: { 'content-type': ['application/json'] }, body: Buffer.from(body) };
        },
      },
    });
  }
}

/** The answer of one call, its body decoded. */
export interface Answer {
  code: number;
  body: string;
  res: EngineResponse;
}

export function answerOf(res: EngineResponse): Answer {
  return { code: res.status, body: Buffer.from(res.body).toString('utf8'), res };
}


export class Fixture {
  readonly root = mkdtempSync(join(tmpdir(), 'step-'));
  readonly hub = new FakeHub();
  readonly wi: string;
  readonly capDir: string;
  readonly messages = new Map<string, { from: string; text: string; at: string; by: string; ref: {wi: string; step: string}; source?: string; project?: string; hub?: string; workItem?: string; step?: string; dispatch?: { step?: string; round?: number; session?: string }; generation?: number }>();
  readonly guard = new Guard({ root: this.root, hub: 'default', stepTimeoutMs: 60000,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }), bus: { publish() {} }, async stop() {},
    pendingwrites: { async enqueue() {} } });
  readonly cell = { root: this.root, guard: this.guard, hub: this.hub.client,
    message: async (id: string) => this.messages.get(id) };
  readonly tools = runTools({ root: this.root, guard: this.guard, hub: 'default', stepServices: productionSteps(this.cell) });
  session = 's';
  step = 'build';
  round = 1;
  model = 'pi:glm-5.3';
  verbs = [...HubVerbs];
  attrs = ['integration', 'note'];
  ready?: Promise<void>;
  constructor(wi: string) { this.wi = wi; this.capDir = join(this.root, wi); }
  as(step: string, round: number) { this.step = step; this.round = round; }
  async start() {
    const { wi, step, round, session, model, guard } = this;
    const steps = [...new Set([step,'wrap'])].map(id => ({ id, run: 'session', hub: { verbs: this.verbs, attrs: this.attrs } }));
    await guard.open(wi, { project: 'proj', slug: 'proj#1', header: { lane: 'fixture', steps }, repos: [] }, {});
    for (let n = 1; n < round; n++) await guard.apply(wi, { kind: 'decision', action: 'next', target: step, why: 'work' }, guard.get(wi));
    await guard.apply(wi, { kind: 'step.started', step, session, model });
  }
  async call(verb: string, args: unknown, session: string | null = this.session): Promise<Answer> {
    await (this.ready ??= this.start());
    const actor = session ? { kind: 'step' as const, session, wi: this.wi } : {kind: 'user' as const};
    try {
      const answer = verb === 'handoff'
        ? await this.tools.call(actor, '/step/handoff', args as { status: 'done'; body: string })
        : await this.tools.stepCall(actor, { verb, args: args as Record<string, unknown> });
      return answerOf({status: 200, headers: {}, body: Buffer.from(JSON.stringify(answer))});
    } catch (error) { return answerOf(answerErrorOf(error)); }
  }
  ledger() { return calls(this.capDir); }
  pending() { return this.ledger().flatMap(l => l.pending ?? []); }
  ownerSays(step: string, id: string, text: string, by = 'owner', at = id) {
    this.messages.set(id, {from:'owner', text, by, at, ref:{step, wi:this.wi}});
  }
  async cleanup() { await this.guard.close(); rmSync(this.root, {recursive:true, force:true}); }
}
