// carries: apps/station/src/faces/shares.ts apps/station/src/station.ts packages/automation/src/shares.ts packages/hub/src/shares.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Automation, ShareContentReply, SharesReply } from '@polyforge/contract';
import { PfRefusal, type api } from '@polyforge/contract/host';
import type { Adapter } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../../src/station.ts';

const password = 'fixture-password';
const origin = 'https://station.test';

async function setupStation(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'station-shares-auto-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(state, { recursive: true });

  const remote = new Map<string, api.SharedItem>();
  let seq = 0;

  const adapter: Adapter = {
    available: async () => true,
    start: async () => { throw new Error('unexpected runtime start'); },
  };
  const config = readConfig({
    PF_STATION_PASSWORD: password,
    PF_STATION_ORIGIN: origin,
    PF_STATION_WORKSPACE: workspace,
    PF_STATION_STATE: state,
    PF_STATION_PF: join(root, 'pf'),
  });
  config.pfCalls = {
    configPath: join(root, 'config.toml'),
    registry: async () => ({
      profiles: [
        { profile: 'team', state: 'serving' },
        { profile: 'old-aihub', state: 'serving' },
      ],
    }),
    hub: async <T>(op: string, at: { profile: string }, run: (ctx: { hub: unknown }) => Promise<T>): Promise<T> => {
      if (at.profile === 'old-aihub') {
        throw new PfRefusal(op, {
          code: 'CORE-400',
          detail: 'kind "automation" is not one of agent, skill, workflow',
          declined: true,
        });
      }
      const hub = {
        listShares: async (kind?: string) => ({
          items: [...remote.values()]
            .filter(item => !kind || item.kind === kind)
            .map(({ content: _c, ...rest }) => rest),
        }),
        getShare: async (kind: string, user: string, item: string) => {
          const found = remote.get(`${kind}/${user}/${item}`);
          if (!found) throw new PfRefusal(op, { code: 'CORE-404', detail: 'missing', declined: true });
          return found;
        },
        putShare: async (kind: string, item: string, req: api.ShareRequest) => {
          seq += 1;
          const saved: api.SharedItem = {
            kind,
            user_id: 'usr_me',
            user_name: '我',
            item,
            name: req.name,
            note: req.note,
            version: req.version,
            hash: `h${seq}`,
            shared_at: `2027-01-01T0${seq}:00:00Z`,
            mine: true,
            removable: true,
            content: req.content,
          };
          remote.set(`${kind}/usr_me/${item}`, saved);
          const { content: _c, ...meta } = saved;
          return meta;
        },
        deleteShare: async (kind: string, user: string, item: string) => {
          remote.delete(`${kind}/${user}/${item}`);
        },
      };
      return run({ hub });
    },
  } as unknown as typeof config.pfCalls;

  const station = createStation({
    config,
    adapters: { pi: adapter, claude: adapter },
    resourceRoots: { cgroup: root, proc: root },
  });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  t.after(() => station.close());
  const { port } = station.server.address() as AddressInfo;

  function rawReq(path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
    return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: any }>((resolve, reject) => {
      const payload = init.body !== undefined ? JSON.stringify(init.body) : undefined;
      const req = request({
        host: '127.0.0.1',
        port,
        path,
        method: init.method ?? 'GET',
        headers: {
          host: 'station.test',
          origin,
          ...(payload !== undefined && { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }),
          ...init.headers,
        },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : null });
        });
      });
      req.on('error', reject);
      if (payload !== undefined) req.end(payload);
      else req.end();
    });
  }

  const login = await rawReq('/api/web-auth', { method: 'POST', body: { password } });
  assert.equal(login.status, 200);
  const cookie = (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
  const call = (path: string, init: { method?: string; body?: unknown } = {}) =>
    rawReq(path, { ...init, headers: { cookie } });

  return { call, remote };
}

test('station shares routes publish, install disabled by default, check slug conflicts, and translate old AIHub CORE-400', async t => {
  const { call, remote } = await setupStation(t);

  const opened = await call('/api/automations', { method: 'POST', body: { action: 'draft' } });
  assert.equal(opened.status, 200);
  const draftId = opened.body.saved as string;
  await call('/api/automations', {
    method: 'POST',
    body: {
      action: 'draft-change',
      id: draftId,
      slug: 'pr-watch',
      name: 'PR 巡检',
      note: '每分钟查 PR',
      script: 'console.log("watch");\n',
      schedule: { kind: 'repeat', everyMinutes: 5 },
      topics: ['github.review'],
    },
  });
  const saved = await call('/api/automations', { method: 'POST', body: { action: 'draft-save', id: draftId } });
  assert.equal(saved.status, 200);
  const version = (saved.body.automations as Automation[]).find(a => a.id === 'pr-watch')!.version!;

  const published = await call('/api/shares', {
    method: 'POST',
    body: { action: 'publish', kind: 'automation', hub: 'team', id: 'pr-watch', version },
  });
  assert.equal(published.status, 200);
  assert.equal(published.body.row.kind, 'automation');

  const oldPublish = await call('/api/shares', {
    method: 'POST',
    body: { action: 'publish', kind: 'automation', hub: 'old-aihub', id: 'pr-watch', version },
  });
  assert.equal(oldPublish.status, 400);
  assert.match(oldPublish.body.error, /这个 AIHub 还不支持自动化，先升级它/);

  const listed = await call('/api/shares?kind=automation');
  assert.equal(listed.status, 200);
  const reply = listed.body as SharesReply;
  assert.deepEqual(reply.hubs.find(h => h.hub === 'old-aihub'), {
    hub: 'old-aihub',
    error: '这个 AIHub 还不支持自动化，先升级它',
  });
  assert.equal(reply.rows.length, 1);

  remote.set('automation/usr_peer/pr-watch', {
    kind: 'automation',
    user_id: 'usr_peer',
    user_name: '小满',
    item: 'pr-watch',
    name: '队友 PR 巡检',
    note: '队友版',
    version: '20270101.2',
    hash: 'h-peer',
    shared_at: '2027-01-01T09:00:00Z',
    mine: false,
    removable: false,
    content: JSON.stringify({
      name: '队友 PR 巡检',
      note: '队友版',
      script: 'console.log("peer");\n',
      schedule: { kind: 'continuous' },
      topics: ['github.review'],
    }),
  });

  const conflict = await call('/api/shares', {
    method: 'POST',
    body: { action: 'install', kind: 'automation', hub: 'team', user: 'usr_peer', item: 'pr-watch' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.reason, 'taken');

  const installed = await call('/api/shares', {
    method: 'POST',
    body: { action: 'install', kind: 'automation', hub: 'team', user: 'usr_peer', item: 'pr-watch', as: 'peer-pr-watch' },
  });
  assert.equal(installed.status, 200);
  assert.equal(installed.body.id, 'peer-pr-watch');

  const listLocal = await call('/api/automations');
  const peer = (listLocal.body.automations as Automation[]).find(a => a.id === 'peer-pr-watch')!;
  assert.equal(peer.enabled, false);
  assert.equal(peer.origin?.item, 'pr-watch');

  const content = await call('/api/shares/content?kind=automation&hub=team&user=usr_peer&item=pr-watch&as=peer-pr-watch');
  assert.equal(content.status, 200);
  const body = content.body as ShareContentReply<'automation'>;
  assert.equal(body.content.script, 'console.log("peer");\n');
  assert.deepEqual(body.compare, { news: [], mine: [] });
});
