// Never retry a proxied write.

import type { EngineResponse } from '@polyforge/contract/host';
import { ERROR_CODES, wistatus } from '@polyforge/contract/host';
import { byteText, diagnosticString, PfError } from '@polyforge/kernel';
import type { HubCore } from './core.ts';
import { missingCredential } from './drain.ts';
import { identityConflict, noteHubFailure, noteHubOK } from './heartbeat.ts';

export const ProxyPrefix = '/api/v1/';
export const WorkItemsCreatePath = ProxyPrefix + 'work-items';

export type SessionWriterStamp = (machineID: string, method: string, path: string, profile: string, body: Uint8Array) => Uint8Array | null;

export interface ProxyRequest {
  method: string;
  escapedPath: string;
  path: string;
  rawQuery: string;
  contentType: string;
  body: Uint8Array;
  signal: AbortSignal;
}

export async function serveProxy(core: HubCore, req: ProxyRequest, profile: string, stamp: SessionWriterStamp): Promise<EngineResponse> {
  const q = diagnosticString(profile);
  // The escaped path, byte for byte: AIHub is the one place that decodes a path segment.
  let path = req.escapedPath;
  if (!path.startsWith(ProxyPrefix)) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, `the data-plane proxy forwards ${ProxyPrefix}* paths only (got ${path})`);
  }
  let why = identityConflict(core);
  if (why !== '') throw new PfError(ERROR_CODES.ErrDaemonConflict, `Cell ${q} refuses AIHub business: ${why}`);
  why = missingCredential(core);
  if (why !== '') throw new PfError(ERROR_CODES.ErrDaemonConflict, `Cell ${q} refuses AIHub business: ${why}`);
  let body = stamp(core.machineID, req.method, req.path, profile, req.body) ?? req.body;
  if (req.rawQuery !== '') path += '?' + req.rawQuery;
  body = await laneBind(core, req.method, path, body);
  const stamped = stampCreateSource(req.method, path, body);
  if (stamped !== null) body = stamped;
  let fwd;
  try {
    fwd = await core.ports.hub.forward(req.method, path, body, req.contentType, { signal: req.signal, sign: stamped !== null });
  } catch (err) {
    if (req.signal.aborted) throw err;
    noteHubFailure(core, err);
    const outcome =
      req.method !== 'GET' && req.method !== 'HEAD'
        ? 'the outcome of this side-effecting request is unknown and it was not resent — check the Hub before repeating it'
        : 'nothing was retried';
    throw new PfError(
      ERROR_CODES.ErrDaemonHubUnavailable,
      `Cell ${q}: its AIHub ${core.server} is unreachable: ${(err as Error).message} — ${outcome}; other Cells are unaffected`,
    );
  }
  if (fwd.status === 401) {
    noteHubFailure(core, new Error("the AIHub refused this Cell's credential (HTTP 401)"));
  } else {
    noteHubOK(core);
  }
  const headers: Record<string, string> = {};
  if (fwd.contentType !== '') headers['content-type'] = fwd.contentType;
  return { status: fwd.status, headers, body: fwd.body };
}

function createFields(method: string, pathQuery: string, body: Uint8Array): Record<string, unknown> | null {
  if (method !== 'POST' || pathQuery !== WorkItemsCreatePath) return null;
  try {
    const value: unknown = JSON.parse(byteText(body));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function stampCreateSource(method: string, pathQuery: string, body: Uint8Array): Uint8Array | null {
  const fields = createFields(method, pathQuery, body);
  if (fields === null) return null;
  const source = fields.source === wistatus.SourceButler ? wistatus.SourceButler : wistatus.SourceAI;
  return Buffer.from(JSON.stringify({ ...fields, source }));
}

export async function laneBind(core: HubCore, method: string, pathQuery: string, body: Uint8Array): Promise<Uint8Array> {
  const fields = createFields(method, pathQuery, body);
  if (fields === null || fields.exclusive === true) return body;
  const { project, bundle_name: bundle } = fields;
  if (typeof project !== 'string' || project === '' || typeof bundle !== 'string' || bundle === '') return body;
  let exclusive: boolean;
  try {
    exclusive = await core.ports.laneExclusive(project, bundle);
  } catch {
    return body;
  }
  return exclusive ? Buffer.from(JSON.stringify({ ...fields, exclusive: true })) : body;
}
