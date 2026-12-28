// User and ticket butler only; the router refuses step and task identities before forwarding.
// The effective key stays in the station. Never retry a proxied write.

import type { EngineResponse } from '@polyforge/contract/host';
import { ERROR_CODES, encodeDocument, wistatus } from '@polyforge/contract/host';
import { rawObject } from '../aihub/fields.ts';
import { byteText, diagnosticString, GoRawJSON, PfError } from '@polyforge/kernel';
import type { HubCore } from './core.ts';
import { missingCredential } from './drain.ts';
import { identityConflict, noteHubFailure, noteHubOK } from './heartbeat.ts';

export const ProxyPrefix = '/api/v1/';
export const WorkItemsCreatePath = ProxyPrefix + 'work-items';

/** The decoded path decides attribution; null leaves an unrelated request untouched. */
export type SessionWriterStamp = (machineID: string, method: string, path: string, profile: string, body: Uint8Array) => Uint8Array | null;

export interface ProxyRequest {
  method: string;
  /** below /aihub */
  escapedPath: string;
  /** decoded, below /aihub */
  path: string;
  rawQuery: string;
  contentType: string;
  body: Uint8Array;
  signal: AbortSignal;
}

export async function serveProxy(core: HubCore, req: ProxyRequest, profile: string, stamp: SessionWriterStamp): Promise<EngineResponse> {
  const q = diagnosticString(profile);
  // the ESCAPED path, byte for byte: the Hub is the one place that decodes a path segment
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
    // the Hub refuses this Cell's credential: the Cell reads degraded — the answer itself is relayed unchanged
    noteHubFailure(core, new Error("the AIHub refused this Cell's credential (HTTP 401)"));
  } else {
    noteHubOK(core);
  }
  const headers: Record<string, string> = {};
  if (fwd.contentType !== '') headers['content-type'] = fwd.contentType;
  return { status: fwd.status, headers, body: fwd.body };
}

// Forward untouched values verbatim: re-serializing would round large numbers and reorder nested keys.
function createFields(body: Uint8Array): Record<string, GoRawJSON> | null {
  return rawObject(byteText(body));
}

/**
 * A work-item create through the proxy comes from a pf CLI process, so its source is set to "ai", or to "butler" when
 * it says so; the request is then signed, so AIHub takes the stamp. The butler stamp only spares its batch and fix
 * tickets a person's approval and lets them file ready. Null for any other request; a body that is not one JSON object
 * is forwarded as it is, for AIHub's own refusal.
 */
export function stampCreateSource(method: string, pathQuery: string, body: Uint8Array): Uint8Array | null {
  if (method !== 'POST' || pathQuery !== WorkItemsCreatePath) return null;
  let fields: Record<string, unknown> | null;
  try {
    fields = createFields(body);
  } catch {
    return null;
  }
  if (fields === null || typeof fields !== 'object') return null;
  const source = rawString(fields['source']) === wistatus.SourceButler ? wistatus.SourceButler : wistatus.SourceAI;
  fields['source'] = new GoRawJSON(JSON.stringify(source));
  return Buffer.from(encodeDocument(fields));
}

/** Null when the field is absent or not a string. */
function rawString(v: unknown): string | null {
  if (!(v instanceof GoRawJSON)) return null;
  try {
    const value = JSON.parse(v.text) ?? '';
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * A create on a lane this host declares `exclusive: true` gets "exclusive": true. No pin is added: the first claim pins
 * the lane on the host that runs it. A body that names no lane, or does not decode, is forwarded as sent.
 */
export async function laneBind(core: HubCore, method: string, pathQuery: string, body: Uint8Array): Promise<Uint8Array> {
  if (method !== 'POST' || pathQuery !== WorkItemsCreatePath) return body;
  let fields: Record<string, unknown> | null;
  try {
    fields = createFields(body);
  } catch {
    return body;
  }
  if (fields === null) return body;
  const bundle = rawString(fields['bundle_name']);
  if (bundle === null || bundle === '') return body;
  const project = rawString(fields['project']) ?? '';
  if (project === '' || rawBool(fields['exclusive']) === true) return body;
  let exclusive: boolean;
  try {
    exclusive = await core.ports.laneExclusive(project, bundle);
  } catch {
    return body;
  }
  if (!exclusive) return body;
  fields['exclusive'] = new GoRawJSON('true');
  try {
    return Buffer.from(encodeDocument(fields));
  } catch {
    return body;
  }
}

/** Null when the field is absent or not a boolean. */
function rawBool(v: unknown): boolean | null {
  if (!(v instanceof GoRawJSON)) return null;
  try {
    const value = JSON.parse(v.text);
    return typeof value === 'boolean' ? value : null;
  } catch {
    return null;
  }
}
