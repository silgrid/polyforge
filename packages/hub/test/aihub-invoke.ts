// aihub-invoke.ts — the TS twin of conformance/go/aihubcall's Invoke: runs
// one client call named as in Go, with Go's JSON arguments, and answers the
// same language-neutral result ({"ok": answer} | {"err": error}). Shared by
// the vector replay (aihub-client.test.ts) and the live AIHub comparison
// (aihub-live.test.ts).

import { GoRawJSON } from '../../kernel/src/index.ts';
import { decode, go, marshal, api, encodeDocument, OrderedObject, type GoType } from '../../contract/index.ts';
import { AihubError, AihubClient, CreateWorkItemRequest, type WorkItemFilter } from '../src/aihub/index.ts';

/** Go client calls the TS client does not carry (dev.30 D7: the message face's delivery cursor); the replays skip their vectors. */
export const notCarried: ReadonlySet<string> = new Set(['DeliverMessage']);

/** A call; an argument is a JSON value, or a GoRawJSON holding the exact text Go decoded (number literals as written). */
export interface Call {
  call: string;
  args?: unknown[] | null;
}

export type Result = { ok: unknown } | { err: { api: api.Error } | { kind: 'other' } };

function fail(e: unknown): Result {
  if (e instanceof AihubError) return { err: { api: JSON.parse(marshal(api.Error, e.toAPIError())) } };
  return { err: { kind: 'other' } };
}

const okBytes = (b: Buffer | null): Result => ({ ok: b === null ? { nil: true } : { b64: b.toString('base64') } });
const okJSON = <T>(t: GoType<T>, v: T): Result => ({ ok: { json: marshal(t, v) } });

/** A Go argument as the JSON text it was written as. */
const text = (v: unknown): string => (v instanceof GoRawJSON ? v.text : JSON.stringify(v));

/** Go's WorkItemFilter (untagged: Go field names) as the TS filter. */
function filter(v: unknown): WorkItemFilter {
  const f = decode(
    go.struct<Record<string, unknown>>('aihubclient.WorkItemFilter', () => [
      go.field('Project', go.string),
      go.field('Status', go.string),
      go.field('Source', go.string),
      go.field('Bundle', go.string),
      go.field('Parent', go.string),
      go.field('Attrs', go.slice(go.string)),
      go.field('Limit', go.int),
      go.field('After', go.string),
    ]),
    text(v),
  );
  return {
    project: f.Project as string | undefined,
    status: f.Status as string | undefined,
    source: f.Source as string | undefined,
    bundle: f.Bundle as string | undefined,
    parent: f.Parent as string | undefined,
    attrs: f.Attrs as string[] | undefined,
    limit: f.Limit as number | undefined,
    after: f.After as string | undefined,
  };
}

/** A generic body argument: JSON null is no body, anything else the JSON value as written. */
const body = (v: unknown): GoRawJSON | null => {
  const t = v === undefined ? 'null' : text(v);
  return t.trim() === 'null' ? null : new GoRawJSON(t);
};

const ProjectContacts = go.slice(api.ProjectMemberContact);

export async function invoke(c: AihubClient, call: Call): Promise<Result> {
  const raw = call.args ?? [];
  // every argument as a plain value too (the raw text decides typed decodes and bodies)
  const a = raw.map((x) => JSON.parse(text(x)) as unknown);
  const s = (i: number) => a[i] as string;
  const n = (i: number) => a[i] as number;
  const typed = <T>(t: GoType<T>, i: number): T => decode(t, text(raw[i]));
  try {
    switch (call.call) {
      case 'SetAPIKey':
        c.setAPIKey(s(0));
        return { ok: null };
      case 'Do':
        return okBytes(await c.doRaw(s(0), s(1), body(raw[2])));
      case 'DoContext':
        return okBytes(await c.doRaw(s(0), s(1), body(raw[2]), { signal: new AbortController().signal }));
      case 'DoNoOut':
        await c.do(s(0), s(1), body(raw[2]));
        return { ok: null };
      case 'SignedDo':
        return okBytes(await c.signedDoRaw(s(0), s(1), body(raw[2])));
      case 'Forward': {
        const r = await c.forward(s(0), s(1), a[2] === null ? null : Buffer.from(a[2] as string, 'base64'), s(3));
        return { ok: { status: r.status, content_type: r.contentType, b64: r.body.toString('base64') } };
      }
      case 'GetWorkItem':
        return okJSON(api.WorkItem, await c.getWorkItem(s(0)));
      case 'GetWorkItemEvents':
        return { ok: { json: encodeDocument((await c.getWorkItemEvents(s(0)))?.map(e => new OrderedObject([
          ['id', e.id ?? 0], ['created_at', e.created_at ?? ''], ['actor', e.actor || undefined],
          ['type', e.type ?? ''], ['payload', e.payload ?? null],
        ])) ?? null) } };
      case 'Queue':
        return okJSON(go.slice(api.WorkItem), await c.queue(s(0)));
      case 'CreateWorkItem':
        return okBytes(await c.createWorkItem(typed(CreateWorkItemRequest, 0)));
      case 'GetWorkItemRaw':
        return okBytes(await c.getWorkItemRaw(s(0)));
      case 'PatchWorkItem':
        return okBytes(await c.patchWorkItem(s(0), typed(go.map(go.any), 1) as Record<string, unknown> | null));
      case 'AddComment':
        return okBytes(await c.addComment(s(0), typed(api.AddCommentRequest, 1)));
      case 'CancelWorkItem':
        return okBytes(await c.cancelWorkItem(s(0)));
      case 'WrapWorkItem':
        return okBytes(await c.wrapWorkItem(s(0), typed(api.WrapRequest, 1)));
      case 'ListWorkItemsRaw':
        return okBytes(await c.listWorkItemsRaw(s(0), s(1), n(2)));
      case 'ListChildren':
        return okJSON(go.slice(api.WorkItem), await c.listChildren(s(0)));
      case 'ListWorkItems':
        return okJSON(go.slice(api.WorkItem), await c.listWorkItems(filter(raw[0])));
      case 'ListWorkItemsFilteredRaw':
        return okBytes(await c.listWorkItemsFilteredRaw(filter(raw[0])));
      case 'ListWorkItemSummariesRaw':
        return okBytes(await c.listWorkItemSummariesRaw(filter(raw[0])));
      case 'WriteAttrs':
        return okJSON(api.WorkItem, await c.writeAttrs(s(0), typed(api.AttrsWriteRequest, 1)));
      case 'ReadyQueueRaw':
        return okBytes(await c.readyQueueRaw(s(0)));
      case 'AddDependency':
        return okBytes(await c.addDependency(s(0), s(1), s(2)));
      case 'RemoveDependency':
        return okBytes(await c.removeDependency(s(0), s(1), s(2)));
      case 'DependenciesRaw':
        return okBytes(await c.dependenciesRaw(s(0)));
      case 'SearchMemories':
        return okBytes(
          await c.searchMemories({
            project: s(0),
            q: s(1),
            type: s(2),
            tags: (a[3] as string[] | null) ?? undefined,
            limit: n(4),
            match: s(5),
            sort: s(6),
            after: s(7),
            writerKind: s(8),
          }),
        );
      case 'GetMemory':
        return okBytes(await c.getMemory(s(0)));
      case 'GetMemoryContent':
        return okBytes(await c.getMemoryContent(s(0)));
      case 'CreateUser':
        return okBytes(await c.createUser(typed(api.UserCreateRequest, 0)));
      case 'ListUsers':
        return okBytes(await c.listUsers());
      case 'GetUser':
        return okBytes(await c.getUser(s(0)));
      case 'PatchUser':
        return okBytes(await c.patchUser(s(0), typed(api.UserPatchRequest, 1)));
      case 'SearchUsers':
        return okBytes(await c.searchUsers(s(0)));
      case 'Me':
        return okBytes(await c.me());
      case 'CreateApiKey':
        return okBytes(await c.createApiKey(typed(api.APIKeyCreateRequest, 0)));
      case 'ListApiKeys':
        return okBytes(await c.listApiKeys());
      case 'RevokeApiKey':
        return okBytes(await c.revokeApiKey(s(0)));
      case 'CreateProject':
        return okBytes(await c.createProject(typed(api.ProjectCreateRequest, 0)));
      case 'ListProjects':
        return okBytes(await c.listProjects(a[0] as boolean));
      case 'GetProject':
        return okBytes(await c.getProject(s(0)));
      case 'PatchProject':
        return okBytes(await c.patchProject(s(0), typed(api.ProjectPatchRequest, 1)));
      case 'DeleteProject':
        return okBytes(await c.deleteProject(s(0), a[1] as boolean));
      case 'DeactivateProject':
        return okBytes(await c.deactivateProject(s(0)));
      case 'RestoreProject':
        return okBytes(await c.restoreProject(s(0)));
      case 'Backup':
        return okBytes(await c.backup());
      case 'Heartbeat':
        return okJSON(api.MachineHeartbeatResult, await c.heartbeat(typed(api.MachineHeartbeat, 0)));
      case 'ListMachinesRaw':
        return okBytes(await c.listMachinesRaw());
      case 'SessionClaim':
        return okJSON(api.SessionClaimResponse, await c.sessionClaim(typed(api.SessionClaimRequest, 0)));
      case 'SessionAttach':
        return okJSON(api.SessionClaimResponse, await c.sessionAttach(s(0), typed(api.SessionAttachRequest, 1)));
      case 'ForceEndSession':
        await c.forceEndSession(s(0), s(1));
        return { ok: null };
      case 'SessionVerify':
        return okJSON(api.SessionVerifyResponse, await c.sessionVerify(s(0), s(1)));
      case 'SessionEnd':
        await c.sessionEnd(s(0), typed(api.SessionEndRequest, 1));
        return { ok: null };
      case 'ResumeParkedWorkItem':
        return okBytes(await c.resumeParkedWorkItem(s(0), typed(api.ResumeParkedRequest, 1)));
      case 'TransitionWorkItem':
        return okBytes(await c.transitionWorkItem(s(0), typed(api.TransitionRequest, 1)));
      case 'Inbox':
        return okJSON(api.MachineInbox, await c.inbox(s(0), n(1)));
      case 'AnswerQuery':
        await c.answerQuery(s(0), typed(api.QueryAnswerBody, 1));
        return { ok: null };
      case 'ProgressQuery':
        return okJSON(api.QueryAnswerBody, await c.progressQuery(s(0), s(1)));
      case 'RekeyMachine':
        return okBytes(await c.rekeyMachine(s(0), s(1)));
      case 'SendMessage':
        return okBytes(await c.sendMessage(typed(api.SendMessage, 0)));
      case 'ListConversations':
        return okBytes(await c.listConversations());
      case 'GetConversation':
        return okBytes(await c.getConversation(s(0)));
      case 'CreateGroup':
        return okBytes(await c.createGroup(typed(api.CreateGroup, 0)));
      case 'AddGroupMembers':
        return okBytes(await c.addGroupMembers(s(0), (a[1] as string[] | null) ?? null));
      case 'LeaveGroup':
        return okBytes(await c.leaveGroup(s(0)));
      case 'DeleteGroup':
        return okBytes(await c.deleteGroup(s(0)));
      case 'ProjectContacts':
        return okJSON(ProjectContacts, await c.projectContacts(s(0)));
      case 'ProjectContactsWithCaller':
        return okJSON(ProjectContacts, await c.projectContactsWithCaller(s(0)));
      case 'ListMessages':
        return okBytes(await c.listMessages(s(0), n(1), n(2), n(3)));
      case 'GetMessage':
        return okBytes(await c.getMessage(s(0)));
      case 'Acknowledge':
        return okBytes(await c.acknowledge(s(0), n(1)));
      case 'AcquireLease':
        return okJSON(api.LeaseGrant, await c.acquireLease(s(0), typed(api.LeaseAcquire, 1)));
      case 'RenewLease':
        return okJSON(api.LeaseGrant, await c.renewLease(s(0), typed(api.LeaseRenew, 1)));
      case 'ReleaseLease':
        return okJSON(api.LeaseGrant, await c.releaseLease(s(0), typed(api.LeaseRelease, 1)));
      case 'LookupLease':
        return okJSON(api.LeaseGrant, await c.lookupLease(s(0), s(1)));
    }
  } catch (e) {
    return fail(e);
  }
  throw new Error(`aihub-invoke: unknown call ${call.call}`);
}
