import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SHARE_CONTENT_MAX_BYTES,
  type ShareKind,
  type ShareMark,
  type ShareOrigin,
} from '@polyforge/contract';
import { PfRefusal, type api } from '@polyforge/contract/host';
import { asPfError, failure } from '@polyforge/kernel';
import { AihubClient } from '../src/aihub/index.ts';
import { createShares, type ShareKinds, type SharePayload } from '../src/shares.ts';
import type { OpContext } from '../src/verbs/admin/ops.ts';

const principal = { kind: 'user' } as const;
const signal = new AbortController().signal;
const verify = () => {};

function stubClient(handler: (method: string, uri: string, body: string) => { status: number; body: unknown }) {
  const seen: { method: string; uri: string; body: string }[] = [];
  const client = new AihubClient('http://hub.invalid', 'secret-key', {
    transport: {
      async send(x) {
        const body = x.body ? x.body.toString('utf8') : '';
        seen.push({ method: x.method, uri: x.requestURI, body });
        const reply = handler(x.method, x.requestURI, body);
        return { status: reply.status, headers: {}, body: Buffer.from(JSON.stringify(reply.body)) };
      },
    },
  });
  return { client, seen };
}

function itemOf(overrides: Partial<api.SharedItem> = {}): api.SharedItem {
  return {
    kind: 'agent',
    user_id: 'usr_a',
    user_name: '小满',
    item: 'team-review',
    name: '接口审阅',
    note: '审阅接口改动',
    version: '20261231.1',
    hash: 'h1',
    shared_at: '2026-12-31T08:00:00Z',
    mine: true,
    removable: true,
    ...overrides,
  };
}

function makeKinds(overrides: Partial<ShareKinds> = {}) {
  const calls: unknown[] = [];
  const port = (kind: ShareKind) => ({
    take: (id: string, version: string): SharePayload => {
      calls.push([kind, 'take', id, version]);
      return {
        item: id,
        name: '接口审阅',
        note: '审阅接口改动',
        version,
        content: { note: '审阅接口改动', prompt: '请审阅改动', opening: '开始审阅' },
      };
    },
    mark: (id: string, version: string, mark: ShareMark) => {
      calls.push([kind, 'mark', id, version, mark]);
    },
    install: (received: { name: string; content: unknown; origin: ShareOrigin }, as?: string) => {
      calls.push([kind, 'install', received, as]);
      return { id: as ?? received.origin.item };
    },
    compare: (id: string, content: unknown) => {
      calls.push([kind, 'compare', id, content]);
      return { news: [], mine: [] };
    },
    adopt: (id: string, content: unknown, origin: ShareOrigin) => {
      calls.push([kind, 'adopt', id, content, origin]);
    },
    keep: (id: string, hash: string) => {
      calls.push([kind, 'keep', id, hash]);
    },
    origin: (id: string): ShareOrigin | undefined => {
      calls.push([kind, 'origin', id]);
      return {
        hub: 'team',
        user: 'usr_a',
        item: id,
        by: '小满',
        version: '20261230.1',
        at: '2026-12-30T08:00:00Z',
        hash: 'h0',
      };
    },
  });
  const kinds: ShareKinds = {
    agent: overrides.agent ?? port('agent'),
    skill: overrides.skill ?? port('skill'),
    workflow: overrides.workflow ?? port('workflow'),
  };
  return { kinds, calls };
}

test('AihubClient share methods hit the four v1 share paths with UTF-8 escaping', async () => {
  const sample = itemOf({ kind: 'workflow', item: '发布检查', name: '发布检查', content: '{"files":{}}' });
  const { client, seen } = stubClient((method, uri) => {
    if (method === 'GET' && uri.startsWith('/api/v1/shares?')) return { status: 200, body: { items: [sample] } };
    if (method === 'DELETE') return { status: 200, body: { ok: true } };
    return { status: 200, body: sample };
  });

  const listed = await client.listShares('workflow');
  assert.equal(listed.items?.length, 1);
  const got = await client.getShare('workflow', 'usr_a', '发布检查');
  assert.equal(got.content, '{"files":{}}');
  const put = await client.putShare('workflow', '发布检查', {
    name: '发布检查',
    note: '核对',
    version: '20261231.1',
    content: '{"files":{}}',
  });
  assert.equal(put.hash, 'h1');
  await client.deleteShare('workflow', 'usr_a', '发布检查');

  const encoded = encodeURIComponent('发布检查');
  assert.deepEqual(
    seen.map(entry => `${entry.method} ${entry.uri}`),
    [
      'GET /api/v1/shares?kind=workflow',
      `GET /api/v1/shares/workflow/usr_a/${encoded}`,
      `PUT /api/v1/shares/workflow/${encoded}`,
      `DELETE /api/v1/shares/workflow/usr_a/${encoded}`,
    ],
  );
  assert.deepEqual(JSON.parse(seen[2]!.body), {
    name: '发布检查',
    note: '核对',
    version: '20261231.1',
    content: '{"files":{}}',
  });
});

test('list omits builtin AIHub and reports old and unreachable hubs while still returning the working hub', async () => {
  const { kinds } = makeKinds();
  const queried: string[] = [];
  const rowOld = itemOf({ item: 'older', shared_at: '2026-12-30T08:00:00Z' });
  const rowNew = itemOf({ item: 'newer', shared_at: '2026-12-31T09:00:00Z' });
  const pf = {
    async hub<T>(op: string, at: { profile: string }, run: (ctx: OpContext) => Promise<T>) {
      queried.push(at.profile);
      if (at.profile === 'old-hub') {
        throw new PfRefusal(op, { code: 'HTTP-404', detail: '404 page not found', declined: true });
      }
      if (at.profile === 'down-hub') {
        throw new PfRefusal(op, { detail: 'connect ECONNREFUSED 127.0.0.1:9', declined: false });
      }
      const hub = {
        listShares: async (kind?: string) => {
          assert.equal(kind, 'agent');
          return { items: [rowOld, rowNew] };
        },
      } as unknown as AihubClient;
      return run({ hub });
    },
  };
  const shares = createShares({
    pf,
    cwd: '/fixture',
    registry: async () => ({
      profiles: [
        { profile: 'default', state: 'serving' },
        { profile: 'old-hub', state: 'serving' },
        { profile: 'down-hub', state: 'degraded' },
        { profile: 'team', state: 'serving' },
        { profile: 'removed-hub', state: 'removed' },
      ],
    }),
    builtin: async () => ({ identity: 'builtin' }),
    kinds,
  });

  const reply = await shares.list(principal, { verify, kind: 'agent' }, signal);
  assert.deepEqual(queried, ['old-hub', 'down-hub', 'team']);
  assert.equal(reply.hubs.some(entry => entry.hub === 'default'), false);
  assert.deepEqual(reply.hubs[0], { hub: 'old-hub', old: true });
  assert.equal(reply.hubs[1]?.hub, 'down-hub');
  assert.match(reply.hubs[1]?.error ?? '', /ECONNREFUSED/);
  assert.deepEqual(reply.hubs[2], { hub: 'team' });
  assert.deepEqual(reply.rows.map(row => `${row.hub}:${row.item}`), ['team:newer', 'team:older']);
});

test('list omits placeholder default hub and keeps foreign default hub', async () => {
  const { kinds } = makeKinds();
  const make = (identity: 'placeholder' | 'foreign') => {
    const queried: string[] = [];
    const shares = createShares({
      pf: {
        async hub<T>(_op: string, at: { profile: string }, run: (ctx: OpContext) => Promise<T>) {
          queried.push(at.profile);
          return run({ hub: { listShares: async () => ({ items: [] }) } as unknown as AihubClient });
        },
      },
      cwd: '/fixture',
      registry: async () => ({ profiles: [{ profile: 'default', state: 'serving' }] }),
      builtin: async () => ({ identity }),
      kinds,
    });
    return { shares, queried };
  };

  const placeholder = make('placeholder');
  const replyPlaceholder = await placeholder.shares.list(principal, { verify, kind: 'skill' }, signal);
  assert.deepEqual(replyPlaceholder, { hubs: [], rows: [] });
  assert.deepEqual(placeholder.queried, []);

  const foreign = make('foreign');
  const replyForeign = await foreign.shares.list(principal, { verify, kind: 'skill' }, signal);
  assert.deepEqual(replyForeign, { hubs: [{ hub: 'default' }], rows: [] });
  assert.deepEqual(foreign.queried, ['default']);
});

test('content reads parsed body and optionally runs compare', async () => {
  const { kinds, calls } = makeKinds();
  const contentPayload = { note: '审阅', prompt: '正文', opening: '开场' };
  const shares = createShares({
    pf: {
      async hub<T>(_op: string, _at: { profile: string }, run: (ctx: OpContext) => Promise<T>) {
        return run({
          hub: {
            getShare: async () => itemOf({ content: JSON.stringify(contentPayload) }),
          } as unknown as AihubClient,
        });
      },
    },
    cwd: '/fixture',
    registry: async () => ({ profiles: [] }),
    kinds,
  });

  const plain = await shares.content(
    principal,
    { verify, kind: 'agent', hub: 'team', user: 'usr_a', item: 'team-review' },
    signal,
  );
  assert.equal(plain.row.hub, 'team');
  assert.equal('content' in plain.row, false);
  assert.deepEqual(plain.content, contentPayload);
  assert.equal('compare' in plain, false);

  const compared = await shares.content(
    principal,
    { verify, kind: 'agent', hub: 'team', user: 'usr_a', item: 'team-review', as: 'local-1' },
    signal,
  );
  assert.deepEqual(compared.compare, { news: [], mine: [] });
  assert.deepEqual(calls, [['agent', 'compare', 'local-1', contentPayload]]);
});

test('publish uploads only taken content, marks the version, and refuses builtin hub and oversize', async () => {
  const sent: { kind: string; item: string; req: api.ShareRequest }[] = [];
  const { kinds, calls } = makeKinds();
  const shares = createShares({
    pf: {
      async hub<T>(_op: string, _at: { profile: string }, run: (ctx: OpContext) => Promise<T>) {
        return run({
          hub: {
            putShare: async (kind: string, item: string, req: api.ShareRequest) => {
              sent.push({ kind, item, req });
              return itemOf({ kind, item, name: req.name, note: req.note, version: req.version, hash: 'h-pub' });
            },
          } as unknown as AihubClient,
        });
      },
    },
    cwd: '/fixture',
    registry: async () => ({ profiles: [] }),
    builtin: async () => ({ identity: 'builtin' }),
    kinds,
  });

  const res = await shares.write(
    principal,
    { verify, body: { action: 'publish', kind: 'agent', hub: 'team', id: 'my-agent', version: '20261231.1' } },
    signal,
  );
  assert.equal(res.ok, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0]!.req.content), { note: '审阅接口改动', prompt: '请审阅改动', opening: '开始审阅' });
  assert.deepEqual(calls, [
    ['agent', 'take', 'my-agent', '20261231.1'],
    ['agent', 'mark', 'my-agent', '20261231.1', { hub: 'team', hash: 'h-pub' }],
  ]);

  await assert.rejects(
    shares.write(
      principal,
      { verify, body: { action: 'publish', kind: 'agent', hub: 'default', id: 'my-agent', version: '20261231.1' } },
      signal,
    ),
    (err: unknown) => asPfError(err)?.httpStatus === 400,
  );

  const hugeKinds = makeKinds({
    workflow: {
      ...kinds.workflow,
      take: () => ({
        item: 'big',
        name: 'big',
        note: 'huge',
        version: '20261231.1',
        content: { files: { 'LANE.md': 'x'.repeat(Math.round(1.3 * SHARE_CONTENT_MAX_BYTES)) } },
      }),
    },
  });
  const hugeShares = createShares({
    pf: {
      async hub() {
        throw new Error('oversize should stop before calling AIHub');
      },
    },
    cwd: '/fixture',
    registry: async () => ({ profiles: [] }),
    kinds: hugeKinds.kinds,
  });
  await assert.rejects(
    hugeShares.write(
      principal,
      { verify, body: { action: 'publish', kind: 'workflow', hub: 'team', id: 'big', version: '20261231.1' } },
      signal,
    ),
    (err: unknown) => {
      const pf = asPfError(err);
      return pf?.httpStatus === 413 && /这个工作流有 1\.3 MB，最多公开 1 MB/.test(pf.detail);
    },
  );
});

test('install, adopt, withdraw and keep dispatch uniformly and translate AIHub refusals', async () => {
  const { kinds, calls } = makeKinds({
    skill: {
      ...makeKinds().kinds.skill,
      install: (received, as) => {
        if (!as) throw failure(409, '已有同名技能。', { reason: 'taken' });
        return { id: as };
      },
    },
  });
  const deleted: string[] = [];
  let nextRefusal: PfRefusal | undefined;
  const latest = itemOf({
    kind: 'skill',
    item: 'check-api',
    name: '接口自查',
    version: '20261231.2',
    hash: 'h2',
    shared_at: '2026-12-31T10:00:00Z',
    content: JSON.stringify({ name: '接口自查', when: '提交前', text: '逐项检查' }),
  });

  const shares = createShares({
    pf: {
      async hub<T>(_op: string, _at: { profile: string }, run: (ctx: OpContext) => Promise<T>) {
        if (nextRefusal) {
          const err = nextRefusal;
          nextRefusal = undefined;
          throw err;
        }
        return run({
          hub: {
            getShare: async () => latest,
            putShare: async () => latest,
            deleteShare: async (kind: string, user: string, item: string) => {
              deleted.push(`${kind}/${user}/${item}`);
            },
          } as unknown as AihubClient,
        });
      },
    },
    cwd: '/fixture',
    registry: async () => ({ profiles: [] }),
    kinds,
  });

  await assert.rejects(
    shares.write(
      principal,
      { verify, body: { action: 'install', kind: 'skill', hub: 'team', user: 'usr_a', item: 'check-api' } },
      signal,
    ),
    (err: unknown) => {
      const pf = asPfError(err);
      return pf?.httpStatus === 409 && (pf.extra?.toJSON() as { reason?: string } | undefined)?.reason === 'taken';
    },
  );

  const installed = await shares.write(
    principal,
    { verify, body: { action: 'install', kind: 'skill', hub: 'team', user: 'usr_a', item: 'check-api', as: 'team-check' } },
    signal,
  );
  assert.deepEqual(installed, { ok: true, id: 'team-check' });

  const adopted = await shares.write(
    principal,
    { verify, body: { action: 'adopt', kind: 'agent', id: 'team-review' } },
    signal,
  );
  assert.equal(adopted.ok, true);
  assert.equal(calls.some(entry => Array.isArray(entry) && entry[0] === 'agent' && entry[1] === 'adopt'), true);

  assert.deepEqual(
    await shares.write(principal, { verify, body: { action: 'keep', kind: 'agent', id: 'team-review', hash: 'h2' } }, signal),
    { ok: true },
  );
  assert.deepEqual(
    await shares.write(principal, { verify, body: { action: 'withdraw', kind: 'skill', hub: 'team', user: 'usr_a', item: 'check-api' } }, signal),
    { ok: true },
  );
  assert.deepEqual(deleted, ['skill/usr_a/check-api']);

  nextRefusal = new PfRefusal('shares put', {
    code: 'CORE-422',
    detail: 'secret',
    extra: { pattern: 'polyforge_key' },
    declined: true,
  });
  await assert.rejects(
    shares.write(principal, { verify, body: { action: 'publish', kind: 'agent', hub: 'team', id: 'a', version: '20261231.1' } }, signal),
    (err: unknown) => {
      const pf = asPfError(err);
      return pf?.httpStatus === 422 && pf.detail.includes('polyforge_key');
    },
  );

  nextRefusal = new PfRefusal('shares delete', { code: 'AUTH-403', detail: 'forbidden', declined: true });
  await assert.rejects(
    shares.write(principal, { verify, body: { action: 'withdraw', kind: 'agent', hub: 'team', user: 'usr_b', item: 'x' } }, signal),
    (err: unknown) => asPfError(err)?.httpStatus === 403,
  );

  nextRefusal = new PfRefusal('shares get', { code: 'CORE-404', detail: 'missing', declined: true });
  await assert.rejects(
    shares.write(principal, { verify, body: { action: 'install', kind: 'agent', hub: 'team', user: 'usr_a', item: 'gone' } }, signal),
    (err: unknown) => asPfError(err)?.httpStatus === 404,
  );

  nextRefusal = new PfRefusal('shares put', { code: 'HTTP-404', detail: 'not found', declined: true });
  await assert.rejects(
    shares.write(principal, { verify, body: { action: 'publish', kind: 'agent', hub: 'team', id: 'a', version: '20261231.1' } }, signal),
    (err: unknown) => asPfError(err)?.httpStatus === 501,
  );
});
