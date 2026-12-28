import { decode, wistatus, type RouteRequest } from '@polyforge/contract/host';
import { CreateWorkItemRequest } from '@polyforge/hub';
import { PfError } from '@polyforge/kernel';
import { DefaultProfile } from '@polyforge/settings';
import type { Connection } from './connect.ts';

type Filing = { connection(profile: string): Connection; log(line: string): void };

// The proxy keeps its own signing and forwarding path. Only the station knows which machine holds the project token.
export function checkCreate(req: RouteRequest, { connection: connectionOf }: Filing) {
  const actor = req.identity;
  let input;
  try { input = decode(CreateWorkItemRequest, Buffer.from(req.body).toString()); }
  catch { throw new PfError('DAEMON-400', 'Invalid work item create body'); }
  if (actor.kind !== 'butler') {
    if (input?.source === wistatus.SourceButler || input?.status === wistatus.StatusReady) throw new PfError('DAEMON-403', 'A ticket is filed as a draft and gets ready by its review and submit');
    return;
  }
  const { cell, project } = actor.claims;
  if (!project || input?.project !== project || input.source !== wistatus.SourceButler) throw new PfError('DAEMON-403', 'Expected the butler’s own project and source');
  const connection = connectionOf(cell);
  if (!connection.projects.rows.has(project)) throw new PfError('DAEMON-403', 'Expected a mapped project');
  if (input.status === wistatus.StatusReady) throw new PfError('DAEMON-403', 'A butler files drafts only');
}

/** A successful proxied write that made a ticket ready rechecks its project (or all mapped projects without one). */
export function readyWrite(req: RouteRequest, res: { status: number; body?: Uint8Array }, { connection: connectionOf, log }: Filing): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
  if (res.status < 200 || res.status >= 300) return;
  let body: unknown;
  try { body = JSON.parse(Buffer.from(res.body ?? []).toString('utf8')); } catch { return; }
  const answer = body && typeof body === 'object' ? body as { status?: unknown; project?: unknown } : undefined;
  if (answer?.status !== 'ready') return;
  const profile = req.identity.kind === 'user' ? req.identity.profile : req.identity.claims.cell;
  let connection: Connection;
  try { connection = connectionOf(profile === '' ? DefaultProfile : profile); }
  catch (error) { log(`daemon: ready check after proxy write: ${(error as Error).message}`); return; }
  const rows = typeof answer.project === 'string' && answer.project !== ''
    ? [connection.projects.rowFor(answer.project)] : [...connection.projects.rows.values()];
  for (const row of rows) {
    if (!row) continue;
    try {
      void Promise.resolve(row.driver.refresh()).catch(error => log(`daemon: ready check after proxy write: ${(error as Error).message}`));
    } catch (error) { log(`daemon: ready check after proxy write: ${(error as Error).message}`); }
  }
}
