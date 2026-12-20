import { op } from '../op.ts';
import { client, type CallRequest } from '../client.ts';
import type {
  LaneCatalogDetail, LaneChatInput, LaneClient, LaneCopySummary, LaneCopyView, LaneDraft, LaneDraftOpen, LaneDraftSummary, LaneDraftUpdate,
  LaneEntry, LaneOpenCopyInput, LaneRead, LaneSeedEntry, LaneVersion, LaneVersionContentView, LaneVersionView,
} from '../lane.ts';
import type { WorkflowSessionView } from '../workflow-session.ts';

export const ownerInbox = {
  list: op('http', 'GET /api/inbox', ['user', 'device']),
  ack: op('http', 'POST /api/inbox/ack', ['user', 'device']),
};

export const laneOps = {
  list: op('http', 'GET /api/lanes', ['user', 'device']),
  read: op('http', 'GET /api/lanes/read', ['user', 'device']),
  publish: op('http', 'POST /api/lanes/publish', ['user']),
  install: op('http', 'POST /api/lanes/install', ['user']),
  seeds: op('http', 'GET /api/lanes/seeds', ['user']),
  catalog: op('http', 'GET /api/lanes/catalog', ['user']),
  remove: op('http', 'POST /api/lanes/remove', ['user']),
  installBuiltin: op('http', 'POST /api/lanes/builtin', ['user']),
  copies: op('http', 'GET /api/lanes/copies', ['user']),
  openCopy: op('http', 'POST /api/lanes/copies', ['user']),
  readCopy: op('http', 'GET /api/lanes/copies/{id}', ['user']),
  writeCopy: op('http', 'PUT /api/lanes/copies/{id}', ['user']),
  discardCopy: op('http', 'DELETE /api/lanes/copies/{id}', ['user']),
  saveCopy: op('http', 'POST /api/lanes/copies/{id}/save', ['user']),
  versions: op('http', 'GET /api/lanes/versions', ['user']),
  versionContent: op('http', 'GET /api/lanes/versions/content', ['user']),
  startFromVersion: op('http', 'POST /api/lanes/versions/start', ['user']),
  ensureSession: op('http', 'POST /api/lanes/sessions', ['user']),
  sessions: op('http', 'GET /api/lanes/sessions', ['user']),
};

const removed = async (): Promise<never> => { throw new Error('工作流草稿接口已由编辑副本取代。'); };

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
    publish: name => call(laneOps.publish, { query, body: { name } }) as Promise<LaneVersion>,
    async install(name, version) {
      return await call(laneOps.install, { query, body: { name, version } }) as { name: string; version: number; registered: boolean };
    },
    seeds: async () => (await call(laneOps.seeds, { query }) as { seeds: LaneSeedEntry[] }).seeds,
    catalog: async () => (await call(laneOps.catalog, { query }) as { lanes: LaneVersion[] }).lanes,
    catalogRead: async (name, version) => {
      const params = scope(); params.set('name', name); params.set('version', String(version));
      const answer = await call(laneOps.catalog, { query: params }) as { detail?: LaneCatalogDetail };
      if (!answer?.detail) throw new Error('Lane catalog detail missing');
      return answer.detail;
    },
    async remove(name, options) {
      await call(laneOps.remove, { query, body: { name, ifHash: options.ifHash } });
    },
    installBuiltin: (name, expected) => call(laneOps.installBuiltin, {
      query, body: { name, seedHash: expected.seedHash, expect: expected.expect,
        ...(expected.ifHash !== undefined ? { ifHash: expected.ifHash } : {}) },
    }) as Promise<LaneEntry>,
    copies: async () => (await call(laneOps.copies, { query }) as { copies: LaneCopySummary[] }).copies,
    openCopy: (open: LaneOpenCopyInput) => call(laneOps.openCopy, { query, body: open }) as Promise<LaneCopyView>,
    readCopy: id => call(laneOps.readCopy, { params: { id }, query }) as Promise<LaneCopyView>,
    writeCopy: (id, input) => call(laneOps.writeCopy, { params: { id }, query, body: input }) as Promise<LaneCopyView>,
    async discardCopy(id) {
      await call(laneOps.discardCopy, { params: { id }, query });
    },
    saveCopy: id => call(laneOps.saveCopy, { params: { id }, query, body: {} }) as Promise<LaneRead>,
    versions: async name => {
      const params = scope(); params.set('name', name);
      return (await call(laneOps.versions, { query: params }) as { versions: LaneVersionView[] }).versions;
    },
    versionContent: async (name, version) => {
      const params = scope(); params.set('name', name); params.set('version', version);
      return (await call(laneOps.versionContent, { query: params }) as { version: LaneVersionContentView }).version;
    },
    startFromVersion: (name, version) => call(laneOps.startFromVersion, { query, body: { name, version } }) as Promise<LaneCopyView>,
    ensureWorkflowSession: input => call(laneOps.ensureSession, { query, body: input }) as Promise<{ success: boolean; sessionId: string; harness: string; cwd: string }>,
    workflowSessions: async options => {
      const params = scope();
      if (options?.id !== undefined) params.set('id', options.id);
      return (await call(laneOps.sessions, { query: params }) as { sessions: WorkflowSessionView[] }).sessions;
    },
    drafts: removed,
    openDraft: removed,
    readDraft: removed,
    writeDraft: removed,
    deleteDraft: removed,
    saveDraft: removed,
    applyProposal: removed,
    chatDraft: removed,
  };
}
