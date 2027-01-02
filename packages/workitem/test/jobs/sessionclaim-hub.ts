import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AihubError } from '@polyforge/hub';
import { GoRawJSON } from '@polyforge/kernel';
import { SessionClaims, SessionClaimsFile, type SessionHub } from '../../src/jobs/sessionclaim.ts';

export interface Call {
  op: string;
  arg: any;
}

export class FakeHub {
  calls: Call[] = [];
  status = 'ready';
  content = '';
  bundle: string | null = 'develop';
  updatedAt = '2026-12-07T09:00:00Z';
  dead: string[] = [];
  deps: { blocking: string; blocked: string; kind: string }[] = [];
  held = '';
  cleanPause = false;
  notes: { id: string; kind: string; state: string }[] = [];
  fail = new Map<string, Error>();

  #maybeFail(op: string): void {
    const e = this.fail.get(op);
    if (e !== undefined) {
      this.fail.delete(op);
      throw e;
    }
  }

  async getWorkItem(id: string): Promise<any> {
    this.calls.push({ op: 'get', arg: id });
    return {
      id: 'wi_1', slug: 'alpha#1', project: 'alpha',
      status: this.status, bundle_name: this.bundle, content: this.content, updated_at: this.updatedAt,
    };
  }
  async transitionWorkItem(id: string, req: any): Promise<Buffer | null> {
    this.calls.push({ op: 'transition', arg: { id, ...req } });
    this.#maybeFail('transition');
    if (this.status !== req.from) {
      throw new AihubError('CORE-409', `is ${this.status}`, new GoRawJSON('{"reason":"STATUS_CHANGED"}'));
    }
    this.status = req.to;
    return null;
  }
  async patchWorkItem(id: string, body: any): Promise<Buffer | null> {
    this.calls.push({ op: 'patch', arg: { id, ...body } });
    if (typeof body.content === 'string') this.content = body.content;
    if (typeof body.clean_pause === 'boolean') this.cleanPause = body.clean_pause;
    if (body.bundle_name !== undefined) {
      this.bundle = body.bundle_name;
      this.updatedAt = '2026-12-07T09:00:01Z';
    }
    if (body.transition) {
      this.status = body.transition.to === 'ready' && this.dead.length > 0 ? 'needs_owner' : body.transition.to;
    }
    return null;
  }
  async dependenciesRaw(): Promise<Buffer> {
    const blocked_by = this.dead.map((slug) => ({ slug, status: 'canceled', kind: 'blocks' }));
    return Buffer.from(JSON.stringify({ blocking: [], blocked_by }));
  }
  async addDependency(blocking: string, blocked: string, kind: string): Promise<any> {
    this.calls.push({ op: 'dependency', arg: { blocking, blocked, kind } });
    this.deps.push({ blocking, blocked, kind });
    return { dependencies: [] };
  }
  async sessionClaim(req: any): Promise<any> {
    this.calls.push({ op: 'claim', arg: req });
    this.#maybeFail('claim-before');
    if (this.status !== 'ready') throw new AihubError('CORE-409', `not claimable (${this.status})`);
    this.status = 'running';
    this.held = req.session_id;
    this.cleanPause = false;
    this.#maybeFail('claim');
    return { claim: {}, work_item: {} };
  }
  async sessionVerify(_wi: string, sid: string): Promise<any> {
    this.calls.push({ op: 'verify', arg: sid });
    this.#maybeFail('verify');
    return { matches: this.held !== '' && this.held === sid, status: this.status, clean_pause: this.cleanPause };
  }
  async sessionEnd(wi: string, req: any): Promise<void> {
    this.calls.push({ op: 'end:' + req.status, arg: { wi, ...req } });
    if (this.held === '' || req.session_id !== this.held) {
      throw new AihubError('CORE-403', 'session does not match the current holder', new GoRawJSON('{"reason":"STALE_SESSION"}'));
    }
    this.#maybeFail('end:' + req.status);
    this.status = req.status;
    if (req.status === 'paused') {
      this.cleanPause = req.clean_pause === true;
    } else if (req.status !== 'wrapping') {
      this.cleanPause = false;
      this.held = '';
    }
  }
  async sessionAttach(wi: string, req: any): Promise<any> {
    this.calls.push({ op: 'attach', arg: { wi, ...req } });
    if (this.held === '' || req.session_id !== this.held) {
      throw new AihubError('CORE-403', 'session does not match the current holder', new GoRawJSON('{"reason":"STALE_SESSION"}'));
    }
    if (this.status !== 'paused' || this.cleanPause) {
      const detail = 'attach requires a paused, non-clean-paused work item';
      throw new AihubError('CORE-409', detail, new GoRawJSON('{"reason":"NOT_ATTACHABLE"}'));
    }
    this.status = 'running';
    this.#maybeFail('attach');
    return { claim: {}, work_item: {} };
  }
  async writeAttrs(id: string, req: any): Promise<any> {
    this.calls.push({ op: 'attrs', arg: { id, key: req.key, value: req.value } });
    return {};
  }
  async addNote(id: string, req: any): Promise<any> {
    this.calls.push({ op: 'note', arg: { id, ...req } });
    const n = { id: 'win_' + (this.notes.length + 1), kind: req.kind, state: 'open' };
    this.notes.push(n);
    return n;
  }
  async workItemNotes(_id: string): Promise<any> {
    return { notes: this.notes };
  }
  async markNote(_id: string, nid: string, req: any): Promise<any> {
    this.calls.push({ op: 'mark', arg: { nid, ...req } });
    const n = this.notes.find((x) => x.id === nid)!;
    n.state = req.state;
    return n;
  }
  ops(): string[] {
    return this.calls.map((c) => c.op);
  }
}

export async function setup(t: any): Promise<{ dir: string; hub: FakeHub; make: () => SessionClaims; logs: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-sessionclaim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hub = new FakeHub();
  const logs: string[] = [];
  const make = (): SessionClaims => new SessionClaims({
    dataDir: dir, hub: hub as unknown as SessionHub,
    machineID: () => 'mach_a', log: (l) => logs.push(l), now: () => new Date('2026-12-07T10:00:00Z'),
  });
  return { dir, hub, make, logs };
}

export async function onDisk(dir: string): Promise<any[]> {
  return JSON.parse(await readFile(join(dir, SessionClaimsFile), 'utf8')).claims;
}

export const settle = () => new Promise((r) => setImmediate(r));
