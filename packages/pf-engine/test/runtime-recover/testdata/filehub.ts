// filehub.ts — the G3/G4 crash tests' aihub (polyforge#286 dev.29 D1e): the Go fakeHub's v1.5 session semantics
// (testhelpers_test.go:41) over one JSON file, so the hub's state outlives the kill -9 of the station that talked to
// it and the next station process (or the parent test) reads it back. Every call is appended to calls.log
// synchronously. Test fixture only: sync fs, one station process at a time.

import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { api } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import type { runtime as seams } from '@polyforge/pf-engine/seams';

export interface HubItem {
  /** the session secret holding the work item ("" none) */
  held: string;
  status: string;
  cleanPause: boolean;
  machine: string;
  sealedHead: string;
}

export interface HubFile {
  items: Record<string, HubItem>;
  /** every SessionEnd that landed: "<wi> <status>" */
  ends: string[];
  /** every SessionClaim that landed: "<wi> <session>" */
  claims: string[];
  /** every SessionAttach that landed: "<wi> <session>" */
  attaches: string[];
}

export function hubPath(dir: string): string {
  return join(dir, 'hub.json');
}

export function readHub(dir: string): HubFile {
  try {
    return JSON.parse(readFileSync(hubPath(dir), 'utf8')) as HubFile;
  } catch {
    return { items: {}, ends: [], claims: [], attaches: [] };
  }
}

export function writeHub(dir: string, h: HubFile): void {
  const p = hubPath(dir);
  writeFileSync(p + '.tmp', JSON.stringify(h, null, 1));
  renameSync(p + '.tmp', p);
}

/** Queues wi at the hub (a submitted work item no session holds). */
export function queueItem(dir: string, wi: string): void {
  const h = readHub(dir);
  h.items[wi] = { held: '', status: 'ready', cleanPause: false, machine: '', sealedHead: '' };
  writeHub(dir, h);
}

function fingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

export class FileHub implements seams.Aihub {
  readonly dir: string;
  readonly bundle: string;
  constructor(dir: string, bundle: string) {
    this.dir = dir;
    this.bundle = bundle;
  }
  private log(line: string): void {
    appendFileSync(join(this.dir, 'calls.log'), line + '\n');
  }
  private item(h: HubFile, wi: string): HubItem {
    return (h.items[wi] ??= { held: '', status: 'ready', cleanPause: false, machine: '', sealedHead: '' });
  }
  private workItem(id: string, status: string): api.WorkItem {
    return {
      id, slug: '', seq: 0, project_id: '', project: 'proj', goal: 'g3', content: null, parent_id: null, status,
      priority: '', milestone: null, labels: null, attrs: null, reporter: '', assignee: null, waiting_on: null,
      bundle_name: null, source: 'human', created_at: '', updated_at: '', closed_at: null,
    };
  }
  private claimResponse(wi: string, it: HubItem, sessionID: string): api.SessionClaimResponse {
    return {
      claim: {
        work_item_id: wi, session_fingerprint: fingerprint(sessionID), machine_id: it.machine, bundle_name: this.bundle,
        claimed_at: '', repos: null, sealed_head: it.sealedHead, sealed_machine: '',
      },
      work_item: this.workItem(wi, it.status),
    };
  }
  async sessionClaim(req: api.SessionClaimRequest): Promise<api.SessionClaimResponse> {
    const h = readHub(this.dir);
    const it = this.item(h, req.work_item_id);
    if (it.held !== '' && it.held !== req.session_id) throw new PfError('CORE-409', 'ALREADY_HELD');
    it.held = req.session_id;
    it.machine = req.machine_id;
    it.status = 'running';
    it.cleanPause = false;
    h.claims.push(`${req.work_item_id} ${req.session_id}`);
    writeHub(this.dir, h);
    this.log(`claim ${req.work_item_id}`);
    return this.claimResponse(req.work_item_id, it, req.session_id);
  }
  async sessionAttach(wi: string, req: api.SessionAttachRequest): Promise<api.SessionClaimResponse> {
    const h = readHub(this.dir);
    const it = this.item(h, wi);
    if (it.held !== req.session_id) throw new PfError('CORE-403', 'STALE_SESSION');
    if (it.status !== 'paused' || it.cleanPause) throw new PfError('CORE-409', 'NOT_ATTACHABLE');
    it.status = 'running';
    h.attaches.push(`${wi} ${req.session_id}`);
    writeHub(this.dir, h);
    this.log(`attach ${wi}`);
    return this.claimResponse(wi, it, req.session_id);
  }
  async sessionVerify(wi: string, sessionID: string): Promise<api.SessionVerifyResponse> {
    const it = this.item(readHub(this.dir), wi);
    this.log(`verify ${wi}`);
    const out: api.SessionVerifyResponse = { work_item_id: wi, matches: false, status: it.status, clean_pause: it.cleanPause };
    if (it.held !== '' && it.held === sessionID) out.matches = true;
    else if (it.held !== '') out.current_fingerprint = fingerprint(it.held);
    return out;
  }
  async sessionEnd(wi: string, req: api.SessionEndRequest): Promise<void> {
    const h = readHub(this.dir);
    const it = this.item(h, wi);
    if (it.held !== '' && it.held !== req.session_id) throw new PfError('CORE-403', 'STALE_SESSION');
    if (it.held === '') throw new PfError('CORE-403', 'STALE_SESSION: no session holds the work item');
    if (['done', 'failed', 'parked', 'canceled', 'draft'].includes(req.status)) it.held = '';
    if (req.status === 'parked' && (req.head_sha ?? '') !== '') it.sealedHead = req.head_sha ?? '';
    it.status = req.status;
    it.cleanPause = req.clean_pause ?? false;
    h.ends.push(`${wi} ${req.status}`);
    writeHub(this.dir, h);
    this.log(`end ${wi} ${req.status}`);
  }
  async getWorkItem(idOrSlug: string): Promise<api.WorkItem> {
    const it = this.item(readHub(this.dir), idOrSlug);
    return this.workItem(idOrSlug, it.status);
  }
  async listChildren(): Promise<api.WorkItem[] | null> {
    return null;
  }
  async writeAttrs(id: string): Promise<api.WorkItem> {
    return this.workItem(id, this.item(readHub(this.dir), id).status);
  }
  async workItemNotes(): Promise<api.RunNotesList> {
    return { notes: [], tickets: [] };
  }
  async markNote(): Promise<api.RunNote> {
    throw new Error('file hub: no run notes');
  }
  async writeRunSummary(): Promise<api.RunSummaryRecord> {
    throw new Error('file hub: no run summaries');
  }
}
