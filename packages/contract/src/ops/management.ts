import { op } from '../op.ts';
import { client, type CallRequest } from '../client.ts';
import type {
  LaneChatInput, LaneClient, LaneDraft, LaneDraftOpen, LaneDraftSummary, LaneDraftUpdate,
  LaneEntry, LaneRead, LaneSeedEntry, LaneVersion,
} from '../lane.ts';

export const ownerInbox = {
  list: op('http', 'GET /api/inbox', ['user', 'device']),
  ack: op('http', 'POST /api/inbox/ack', ['user', 'device']),
};

export const laneOps = {
  list: op('http', 'GET /api/lanes', ['user', 'device']),
  read: op('http', 'GET /api/lanes/read', ['user', 'device']),
  write: op('http', 'POST /api/lanes/write', ['user']),
  copy: op('http', 'POST /api/lanes/copy', ['user']),
  reset: op('http', 'POST /api/lanes/reset', ['user']),
  publish: op('http', 'POST /api/lanes/publish', ['user']),
  install: op('http', 'POST /api/lanes/install', ['user']),
  seeds: op('http', 'GET /api/lanes/seeds', ['user']),
  catalog: op('http', 'GET /api/lanes/catalog', ['user']),
  remove: op('http', 'POST /api/lanes/remove', ['user']),
  installBuiltin: op('http', 'POST /api/lanes/builtin', ['user']),
  drafts: op('http', 'GET /api/lanes/drafts', ['user']),
  openDraft: op('http', 'POST /api/lanes/drafts', ['user']),
  readDraft: op('http', 'GET /api/lanes/drafts/{id}', ['user']),
  writeDraft: op('http', 'PUT /api/lanes/drafts/{id}', ['user']),
  deleteDraft: op('http', 'DELETE /api/lanes/drafts/{id}', ['user']),
  saveDraft: op('http', 'POST /api/lanes/drafts/{id}/save', ['user']),
  applyProposal: op('http', 'POST /api/lanes/drafts/{id}/apply', ['user']),
  chatDraft: op('http', 'POST /api/lanes/drafts/{id}/chat', ['user']),
};

export function laneClient(transport: (request: CallRequest) => Promise<unknown>,
  { workspace, project, profile }: { workspace: string; project: string; profile?: string }): LaneClient {
  const call = client(transport);
  const scope = () => new URLSearchParams({
    workspace, project, ...(profile !== undefined ? { profile } : {}),
  });
  const query = scope();
  return {
    list: async () => (await call(laneOps.list, { query }) as { lanes: LaneEntry[] }).lanes,
    read: name => {
      const params = scope();
      params.set('name', name);
      return call(laneOps.read, { query: params }) as Promise<LaneRead>;
    },
    async write(name, files, options) {
      await call(laneOps.write, {
        query, body: { name, files, ...(options?.ifHash !== undefined ? { ifHash: options.ifHash } : {}) },
      });
    },
    async copy(name, target) { await call(laneOps.copy, { query, body: { name, target } }); },
    async reset(name) { await call(laneOps.reset, { query, body: { name } }); },
    publish: name => call(laneOps.publish, { query, body: { name } }) as Promise<LaneVersion>,
    async install(name, version) {
      return await call(laneOps.install, { query, body: { name, version } }) as { name: string; version: number; registered: boolean };
    },
    seeds: async () => (await call(laneOps.seeds, { query }) as { seeds: LaneSeedEntry[] }).seeds,
    catalog: async () => (await call(laneOps.catalog, { query }) as { lanes: LaneVersion[] }).lanes,
    async remove(name, options) {
      await call(laneOps.remove, {
        query, body: { name, ...(options?.ifHash !== undefined ? { ifHash: options.ifHash } : {}) },
      });
    },
    installBuiltin: name => call(laneOps.installBuiltin, { query, body: { name } }) as Promise<LaneEntry>,
    drafts: async () => (await call(laneOps.drafts, { query }) as { drafts: LaneDraftSummary[] }).drafts,
    openDraft: (open: LaneDraftOpen) => call(laneOps.openDraft, { query, body: open }) as Promise<LaneDraft>,
    readDraft: id => call(laneOps.readDraft, { params: { id }, query }) as Promise<LaneDraft>,
    writeDraft: (id, update: LaneDraftUpdate & { ifRevision: number }) =>
      call(laneOps.writeDraft, { params: { id }, query, body: update }) as Promise<LaneDraft>,
    async deleteDraft(id, options) {
      const params = scope();
      if (options?.ifRevision !== undefined) params.set('ifRevision', String(options.ifRevision));
      await call(laneOps.deleteDraft, { params: { id }, query: params });
    },
    saveDraft: (id, input: { ifRevision: number }) =>
      call(laneOps.saveDraft, { params: { id }, query, body: input }) as Promise<LaneEntry>,
    applyProposal: (id, input: { ifRevision: number; proposalId: string }) =>
      call(laneOps.applyProposal, { params: { id }, query, body: input }) as Promise<LaneDraft>,
    chatDraft: (id, input: LaneChatInput, signal?: AbortSignal) =>
      call(laneOps.chatDraft, {
        params: { id }, query, body: input, ...(signal !== undefined ? { signal } : {}),
      }) as Promise<LaneDraft>,
  };
}
