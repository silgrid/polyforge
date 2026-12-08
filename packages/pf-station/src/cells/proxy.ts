// proxy.ts — the data-plane proxy `ANY /aihub/{path...}` (polyforge#286 dev.29 E5). Go:
// internal/polyforge/daemon/proxy.go and exclusive.go. Every AIHub business call of the user face reaches the Hub
// through the routed Cell's effective connection — the AIHub key never leaves the station process. Method, escaped
// path, query and body are forwarded, status, Content-Type and body answered unchanged; save a work-item create on an
// `exclusive: true` lane (forwarded with "exclusive": true), a work-item create or re-bind naming a lane this host
// resolves (forwarded with its "lane_pin", dev.31 REG-HOST: laneBind) and a session memory create (stamped with the
// Cell's writer, E1's writerstamp, handed in). Only /api/v1/ paths; no retry.
//
// Reach: the user face only — the guard (E0) refuses a step or task token DAEMON-403 before the handler ("agents hold
// no AIHub access").

import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES, GoRawJSON, api, decode, go, marshal, wistatus, type GoType } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { LaneSet } from '@polyforge/pf-core/workflow';
import { stampSessionWriter } from '../step/index.ts';
import type { CellCore } from './core.ts';
import { missingCredential } from './drain.ts';
import { identityConflict, noteHubFailure, noteHubOK } from './heartbeat.ts';
import { cellPlan } from './reload.ts';

/** Go proxyPrefix. */
export const ProxyPrefix = '/api/v1/';
/** Go workItemsCreatePath. */
export const WorkItemsCreatePath = ProxyPrefix + 'work-items';

/**
 * E1's session-writer stamp (Go stampSessionWriter, writerstamp.go): the body to forward instead (null = unchanged);
 * throws PfError DAEMON-400 for a session memory create it cannot stamp. path is the decoded business path.
 */
export type SessionWriterStamp = (core: CellCore, method: string, path: string, profile: string, body: Uint8Array) => Uint8Array | null;

/** E1's stamp as the proxy calls it (the routed Cell's machine id and profile): registerCells' default. */
export const sessionWriterStamp: SessionWriterStamp = (core, method, path, profile, body) => stampSessionWriter(core.machineID, method, path, profile, body);

/** One proxied request (the route's view of it). */
export interface ProxyRequest {
  method: string;
  /** the escaped path below /aihub (Go strings.TrimPrefix(r.URL.EscapedPath(), "/aihub")) */
  escapedPath: string;
  /** the decoded path below /aihub (Go strings.TrimPrefix(r.URL.Path, "/aihub")) */
  path: string;
  rawQuery: string;
  contentType: string;
  body: Uint8Array;
  signal: AbortSignal;
}

/** Go serveProxy: forwards one business request through core's connection. */
export async function serveProxy(core: CellCore, req: ProxyRequest, profile: string, stamp: SessionWriterStamp | null): Promise<EngineResponse> {
  const q = gostd.goQuote(profile);
  // the ESCAPED path, byte for byte: the Hub is the one place that decodes a path segment
  let path = req.escapedPath;
  if (!path.startsWith(ProxyPrefix)) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, `the data-plane proxy forwards ${ProxyPrefix}* paths only (got ${path})`);
  }
  let why = identityConflict(core);
  if (why !== '') throw new PfError(ERROR_CODES.ErrDaemonConflict, `Cell ${q} refuses AIHub business: ${why}`);
  why = missingCredential(core);
  if (why !== '') throw new PfError(ERROR_CODES.ErrDaemonConflict, `Cell ${q} refuses AIHub business: ${why}`);
  let body = req.body;
  // the session memory create is stamped with the routed Cell's writer before anything is forwarded (E1)
  if (stamp !== null) {
    const stamped = stamp(core, req.method, req.path, profile, body);
    if (stamped !== null) body = stamped;
  }
  if (req.rawQuery !== '') path += '?' + req.rawQuery;
  body = exclusiveCreate(core, req.method, path, body);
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

const rawMap = go.map(go.raw);

/**
 * stampCreateSource: for a work-item create through the proxy — a pf CLI process, a session agent's or a script's —
 * the body with source "ai", or "butler" when it says so (pf running as the butler), forwarded signed so AIHub takes
 * the stamp; null for any other request. The butler stamp only spares its batch, rehearsal and fix tickets a
 * person's approval and lets them file ready: a guard against slips, not a boundary — the proxy serves the user face
 * alone. A create the page makes runs in-process without the proxy and is filed human; a body that is not one JSON
 * object is forwarded as it is, for AIHub's own refusal.
 */
export function stampCreateSource(method: string, pathQuery: string, body: Uint8Array): Uint8Array | null {
  if (method !== 'POST' || pathQuery !== WorkItemsCreatePath) return null;
  let fields: Record<string, unknown> | null;
  try {
    fields = decode(rawMap, gostd.decodeGoString(body)) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (fields === null || typeof fields !== 'object') return null;
  const source = rawString(fields['source']) === wistatus.SourceButler ? wistatus.SourceButler : wistatus.SourceAI;
  fields['source'] = new GoRawJSON(JSON.stringify(source));
  return gostd.encodeGoString(marshal(rawMap, fields));
}

/** Go json.Unmarshal(raw, &s) of one field: the string, or null when it does not decode (absent included). */
function rawString(v: unknown): string | null {
  if (!(v instanceof GoRawJSON)) return null;
  try {
    return decode(go.string, v.text) ?? '';
  } catch {
    return null;
  }
}

/** Go exclusiveCreate: body, or for a work-item create on an exclusive lane the body with "exclusive": true. */
export function exclusiveCreate(core: CellCore, method: string, pathQuery: string, body: Uint8Array): Uint8Array {
  if (method !== 'POST' || pathQuery !== WorkItemsCreatePath) return body;
  let fields: Record<string, unknown> | null;
  try {
    fields = decode(rawMap, gostd.decodeGoString(body)) as Record<string, unknown> | null;
  } catch {
    return body;
  }
  if (fields === null || fields === undefined) return body;
  const project = rawString(fields['project']);
  const bundle = rawString(fields['bundle_name']);
  if (project === null || bundle === null || project === '' || bundle === '') return body;
  if (!laneExclusive(core, project, bundle)) return body;
  fields['exclusive'] = new GoRawJSON('true');
  try {
    return gostd.encodeGoString(marshal(rawMap, fields as Record<string, never>));
  } catch {
    return body;
  }
}

/** Go laneExclusive: the project's lane set loads bundle and it declares `exclusive: true`. */
export function laneExclusive(core: CellCore, project: string, bundle: string): boolean {
  if (core.workflowsDir === '') return false;
  let ws: string;
  try {
    ws = cellPlan(core).workspaceFor(project);
  } catch {
    ws = '';
  }
  try {
    const { lane, error } = LaneSet.forWorkspace(core.workflowsDir, ws).load(bundle);
    return error === null && lane !== null && lane.exclusive;
  } catch {
    return false;
  }
}

/** One work item's own path (PATCH /api/v1/work-items/{id}: a re-bind names bundle_name there). */
const workItemPathRe = /^\/api\/v1\/work-items\/([^/?]+)$/;

const ProjectOf: GoType<{ project?: string }> = go.struct('cells.projectOf', () => [go.field('project', go.string)]);

/** projectOf: the project of the work item id as the Hub answers it ("" when it cannot be read). */
async function projectOf(core: CellCore, id: string): Promise<string> {
  try {
    const fwd = await core.ports.hub.forward('GET', WorkItemsCreatePath + '/' + id, null, '');
    if (fwd.status !== 200) return '';
    return decode(ProjectOf, Buffer.from(fwd.body).toString('utf8'))?.project ?? '';
  } catch {
    return '';
  }
}

/**
 * laneBind (dev.31 REG-HOST, workflow-design §5.3 rule 1): body, or for a work-item create (POST /api/v1/work-items)
 * or re-bind (PATCH /api/v1/work-items/{id} naming bundle_name) the body with the "lane_pin" this host resolves for
 * its lane (CellPorts.laneBinding: built-in, the project's installed public version, the workspace's lane and its
 * hash) — and, for a create on a lane declaring `exclusive: true` (an installed public lane's too, which
 * exclusiveCreate's two sources cannot see), with "exclusive": true. A body that names its own lane_pin keeps it;
 * one that names no lane, or a lane this host cannot resolve, is forwarded as sent — the work item then gets its pin
 * at its first claim. AIHub checks the pin (a public one must be the project's install).
 */
export async function laneBind(core: CellCore, method: string, pathQuery: string, body: Uint8Array): Promise<Uint8Array> {
  const create = method === 'POST' && pathQuery === WorkItemsCreatePath;
  const rebind = method === 'PATCH' ? workItemPathRe.exec(pathQuery) : null;
  if (!create && rebind === null) return body;
  let fields: Record<string, unknown> | null;
  try {
    fields = decode(rawMap, gostd.decodeGoString(body)) as Record<string, unknown> | null;
  } catch {
    return body;
  }
  if (fields === null || fields === undefined) return body;
  const bundle = rawString(fields['bundle_name']);
  if (bundle === null || bundle === '') return body;
  const project = create ? rawString(fields['project']) ?? '' : await projectOf(core, rebind![1]!);
  if (project === '') return body;
  let binding: { pin: api.LanePin | null; exclusive: boolean };
  try {
    binding = await core.ports.laneBinding(project, bundle);
  } catch {
    return body;
  }
  let changed = false;
  if (binding.pin !== null && !Object.hasOwn(fields, 'lane_pin')) {
    fields['lane_pin'] = new GoRawJSON(marshal(api.LanePin, binding.pin));
    changed = true;
  }
  if (create && binding.exclusive && rawBool(fields['exclusive']) !== true) {
    fields['exclusive'] = new GoRawJSON('true');
    changed = true;
  }
  if (!changed) return body;
  try {
    return gostd.encodeGoString(marshal(rawMap, fields as Record<string, never>));
  } catch {
    return body;
  }
}

/** rawBool: a field's boolean, or null when it does not decode as one (absent included). */
function rawBool(v: unknown): boolean | null {
  if (!(v instanceof GoRawJSON)) return null;
  try {
    return decode(go.bool, v.text) ?? null;
  } catch {
    return null;
  }
}
