import { op } from '../op.ts';
import { client, type CallRequest } from '../client.ts';
import type { LaneClient } from '../lane.ts';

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
};

export function laneClient(transport: (request: CallRequest) => Promise<unknown>,
  { workspace, project }: { workspace: string; project: string }): LaneClient {
  const call = client(transport);
  const query = new URLSearchParams({ workspace, project });
  return {
    list: async () => (await call(laneOps.list, { query }) as { lanes: Awaited<ReturnType<LaneClient['list']>> }).lanes,
    read: name => call(laneOps.read, { query: new URLSearchParams({ workspace, project, name }) }) as ReturnType<LaneClient['read']>,
    async write(name, files) { await call(laneOps.write, { query, body: { name, files } }); },
    async copy(name, target) { await call(laneOps.copy, { query, body: { name, target } }); },
    async reset(name) { await call(laneOps.reset, { query, body: { name } }); },
    publish: name => call(laneOps.publish, { query, body: { name } }) as ReturnType<LaneClient['publish']>,
    async install(name, version) { await call(laneOps.install, { query, body: { name, version } }); },
  };
}
