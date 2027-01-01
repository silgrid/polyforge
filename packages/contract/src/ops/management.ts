import { op } from '../op.ts';
import { client, type CallRequest } from '../client.ts';
import type {
  LaneClient, LaneCopySummary, LaneCopyView,
  LaneEntry, LaneOpenCopyInput, LaneRead, LaneSaveOptions, LaneTrial, LaneVersionContentView, LaneVersionView,
} from '../lane.ts';
import type { WorkflowSessionView } from '../workflow-session.ts';

export const ownerInbox = {
  list: op('http', 'GET /api/inbox', ['user', 'device']),
  ack: op('http', 'POST /api/inbox/ack', ['user', 'device']),
};

export const laneOps = {
  list: op('http', 'GET /api/lanes', ['user', 'device']),
  read: op('http', 'GET /api/lanes/read', ['user', 'device']),
  remove: op('http', 'POST /api/lanes/remove', ['user']),
  copies: op('http', 'GET /api/lanes/copies', ['user']),
  openCopy: op('http', 'POST /api/lanes/copies', ['user']),
  readCopy: op('http', 'GET /api/lanes/copies/{id}', ['user']),
  writeCopy: op('http', 'PUT /api/lanes/copies/{id}', ['user']),
  discardCopy: op('http', 'DELETE /api/lanes/copies/{id}', ['user']),
  saveCopy: op('http', 'POST /api/lanes/copies/{id}/save', ['user']),
  versions: op('http', 'GET /api/lanes/versions', ['user']),
  versionContent: op('http', 'GET /api/lanes/versions/content', ['user']),
  startFromVersion: op('http', 'POST /api/lanes/versions/start', ['user']),
  useVersion: op('http', 'POST /api/lanes/versions/use', ['user']),
  keepMine: op('http', 'POST /api/lanes/versions/keep', ['user']),
  trial: op('http', 'GET /api/lanes/trial', ['user', 'device']),
  trialCopy: op('http', 'GET /api/lanes/copies/{id}/trial', ['user']),
  ensureSession: op('http', 'POST /api/lanes/sessions', ['user']),
  sessions: op('http', 'GET /api/lanes/sessions', ['user']),
};

export function laneClient(transport: (request: CallRequest) => Promise<unknown>): LaneClient {
  const call = client(transport);
  const query = (fields: Record<string, string>) => new URLSearchParams(fields);
  return {
    list: async () => (await call(laneOps.list) as { lanes: LaneEntry[] }).lanes,
    read: name => call(laneOps.read, { query: query({ name }) }) as Promise<LaneRead>,
    async remove(name, options) {
      await call(laneOps.remove, { body: { name, ifHash: options.ifHash } });
    },
    copies: async () => (await call(laneOps.copies) as { copies: LaneCopySummary[] }).copies,
    openCopy: (open: LaneOpenCopyInput) => call(laneOps.openCopy, { body: open }) as Promise<LaneCopyView>,
    readCopy: id => call(laneOps.readCopy, { params: { id } }) as Promise<LaneCopyView>,
    writeCopy: (id, input) => call(laneOps.writeCopy, { params: { id }, body: input }) as Promise<LaneCopyView>,
    async discardCopy(id) {
      await call(laneOps.discardCopy, { params: { id } });
    },
    saveCopy: (id: string, options?: LaneSaveOptions) => call(laneOps.saveCopy, {
      params: { id },
      body: {
        ...(options?.overwrite ? { overwrite: true } : {}),
        ...(options?.ifHash ? { ifHash: options.ifHash } : {}),
      },
    }) as Promise<LaneRead>,
    versions: async name =>
      (await call(laneOps.versions, { query: query({ name }) }) as { versions: LaneVersionView[] }).versions,
    versionContent: async (name, version) =>
      (await call(laneOps.versionContent, { query: query({ name, version }) }) as { version: LaneVersionContentView }).version,
    startFromVersion: (name, version) => call(laneOps.startFromVersion, { body: { name, version } }) as Promise<LaneCopyView>,
    useVersion: (name, version) => call(laneOps.useVersion, {
      body: version === undefined ? { name } : { name, version },
    }) as Promise<LaneRead>,
    async keepMine(name) {
      await call(laneOps.keepMine, { body: { name } });
    },
    trial: name => call(laneOps.trial, { query: query({ name }) }) as Promise<LaneTrial>,
    trialCopy: id => call(laneOps.trialCopy, { params: { id } }) as Promise<LaneTrial>,
    ensureWorkflowSession: input => call(laneOps.ensureSession, { body: input }) as Promise<{ success: boolean; sessionId: string; harness: string; cwd: string }>,
    workflowSessions: async options =>
      (await call(laneOps.sessions, { query: query(options?.id === undefined ? {} : { id: options.id }) }) as { sessions: WorkflowSessionView[] }).sessions,
  };
}
