import { createHash } from 'node:crypto';

const shareHash = content => createHash('sha256').update(JSON.stringify(content)).digest('hex');

export function createSharesHost(options = {}, ports) {
  const hubs = structuredClone(options.hubs ?? []);
  const rows = structuredClone(options.rows ?? []).map(row => ({
    ...row,
    hash: row.hash ?? shareHash(row.content),
    shared_at: row.shared_at ?? '2026-12-31T12:00:00Z',
    mine: Boolean(row.mine),
    removable: row.removable ?? Boolean(row.mine),
  }));

  const strip = ({ content: _content, ...row }) => row;
  const findRow = (kind, hub, user, item) =>
    rows.find(row => row.kind === kind && row.hub === hub && row.user_id === user && row.item === item);

  function setState(next = {}) {
    if (next.hubs) hubs.splice(0, hubs.length, ...structuredClone(next.hubs));
    if (next.rows) {
      rows.splice(0, rows.length, ...structuredClone(next.rows).map(row => ({
        ...row,
        hash: row.hash ?? shareHash(row.content),
        shared_at: row.shared_at ?? '2026-12-31T12:00:00Z',
        mine: Boolean(row.mine),
        removable: row.removable ?? Boolean(row.mine),
      })));
    }
    if (next.upsert) {
      const incoming = structuredClone(next.upsert);
      incoming.hash ??= shareHash(incoming.content);
      incoming.shared_at ??= '2026-12-31T13:00:00Z';
      incoming.mine = Boolean(incoming.mine);
      incoming.removable = incoming.removable ?? incoming.mine;
      const at = rows.findIndex(r => r.kind === incoming.kind && r.hub === incoming.hub && r.user_id === incoming.user_id && r.item === incoming.item);
      if (at >= 0) rows[at] = incoming;
      else rows.unshift(incoming);
    }
  }

  function handleWrite(input) {
    const port = ports[input?.kind];
    if (!port) return [{ error: '请求字段无效。', ok: false, outcome: 'refused' }, 400];
    if (input.action === 'publish') {
      const hub = hubs.find(h => h.hub === input.hub);
      if (!hub) return [{ error: '找不到这个 AIHub。', ok: false, outcome: 'refused' }, 400];
      if (hub.old) return [{ error: '这个 AIHub 还没升级到能公开的版本。', ok: false, outcome: 'refused' }, 501];
      const taken = port.take(input.id, input.version);
      if (taken.error) return [taken.error, taken.status];
      const hash = shareHash(taken.content);
      const entry = {
        hub: input.hub,
        kind: input.kind,
        user_id: 'usr_me',
        user_name: '我',
        item: taken.item,
        name: taken.name,
        note: taken.note,
        version: taken.version,
        hash,
        shared_at: '2026-12-31T14:20:00Z',
        mine: true,
        removable: true,
        content: structuredClone(taken.content),
      };
      const at = rows.findIndex(r => r.kind === entry.kind && r.hub === entry.hub && r.user_id === entry.user_id && r.item === entry.item);
      if (at >= 0) rows[at] = entry;
      else rows.unshift(entry);
      port.mark(input.id, input.version, { hub: input.hub, hash });
      return [{ ok: true, row: strip(entry) }];
    }
    if (input.action === 'withdraw') {
      const at = rows.findIndex(r => r.kind === input.kind && r.hub === input.hub && r.user_id === input.user && r.item === input.item);
      if (at >= 0) {
        if (!rows[at].removable) return [{ error: '没有权限撤下这一项。', ok: false, outcome: 'refused' }, 403];
        rows.splice(at, 1);
      }
      return [{ ok: true }];
    }
    if (input.action === 'install') {
      const row = findRow(input.kind, input.hub, input.user, input.item);
      if (!row) return [{ error: '这一项在 AIHub 上已经不在了，请刷新后重试。', ok: false, outcome: 'refused' }, 404];
      const origin = { hub: row.hub, user: row.user_id, item: row.item, by: row.user_name, version: row.version, at: row.shared_at, hash: row.hash };
      const res = port.install({ name: row.name, content: structuredClone(row.content), origin }, input.as);
      if (res.error) return [res.error, res.status];
      return [{ ok: true, id: res.id }];
    }
    if (input.action === 'adopt') {
      const origin = port.origin(input.id);
      if (!origin) return [{ error: '这一项不是从 AIHub 安装的。', ok: false, outcome: 'refused' }, 409];
      const row = findRow(input.kind, origin.hub, origin.user, origin.item);
      if (!row) return [{ error: '这一项在 AIHub 上已经不在了，请刷新后重试。', ok: false, outcome: 'refused' }, 404];
      if (input.kind === 'automation' && input.hash && input.hash !== row.hash) {
        return [{ error: '这个自动化任务在 AIHub 上又有新改动，请重新查看脚本后再确认。', reason: 'changed', ok: false, outcome: 'refused' }, 409];
      }
      const nextOrigin = { hub: row.hub, user: row.user_id, item: row.item, by: row.user_name, version: row.version, at: row.shared_at, hash: row.hash };
      port.adopt(input.id, structuredClone(row.content), nextOrigin);
      return [{ ok: true, row: strip(row) }];
    }
    if (input.action === 'keep') {
      port.keep(input.id, input.hash);
      return [{ ok: true }];
    }
    return [{ error: '请求字段无效。', ok: false, outcome: 'refused' }, 400];
  }

  return {
    setState,
    route(method, pathname, searchParams, input) {
      if (pathname === '/api/shares' && method === 'GET') {
        const kind = searchParams.get('kind');
        const filtered = kind ? rows.filter(r => r.kind === kind) : rows;
        return [{ hubs: structuredClone(hubs), rows: filtered.map(strip) }];
      }
      if (pathname === '/api/shares/content' && method === 'GET') {
        const kind = searchParams.get('kind');
        const row = findRow(kind, searchParams.get('hub'), searchParams.get('user'), searchParams.get('item'));
        if (!row) return [{ error: '这一项在 AIHub 上已经不在了，请刷新后重试。' }, 404];
        const as = searchParams.get('as');
        const compare = as ? ports[kind]?.compare(as, structuredClone(row.content)) : undefined;
        return [{ row: strip(row), content: structuredClone(row.content), ...(compare !== undefined && { compare }) }];
      }
      if (pathname === '/api/shares' && method === 'POST') return handleWrite(input);
      return undefined;
    },
  };
}
