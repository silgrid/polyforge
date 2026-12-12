import { alertsList } from '@polyforge/pf-cli/verbs/fleet';
import { cellRows, readRegistry } from '../../../apps/workstation/service/cells.ts';
import { HttpError, json } from '../../../apps/workstation/service/http.ts';
import { PfRefusal, settled } from '../../../apps/workstation/service/station-pf.ts';
import type { Pf } from '../../../apps/workstation/service/station-pf.ts';
import type { RouteHandler } from '../../../apps/workstation/service/workspace-index.ts';

// GET /api/alerts: the open alert records of every serving Cell's AIHub, read through the station's pf in process in
// the workstation root — what a paired phone polls to raise its notifications. Read only. Reach: the host login (a
// browser's or a paired device's) only; a step or task agent's process has none, so it gets the 401 every route
// behind the login answers.

const readTimeoutMs = 5000;
const unreadable = '无法读取告警。';

type Alert = { id: string; kind: string; subject: string; detail: string; openedAt: string };
type CellAlerts = { profile: string } & ({ alerts: Alert[] } | { unsupported: true } | { error: string });

export function createAlertsRoute({ pf, cwd }: { pf: Pf; cwd: string }): RouteHandler {
  return async (req, res, url, { verify }) => {
    if (url.pathname !== '/api/alerts') return false;
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, '查询参数无效。');
    let registry;
    try { registry = await readRegistry(pf, cwd); } catch { throw new HttpError(503, '无法读取 AIHub 列表。'); }
    verify();
    const serving = (cellRows(registry) ?? []).filter(row => row.state === 'serving' || row.state === 'degraded');
    const cells = await Promise.all(serving.map(async ({ profile }): Promise<CellAlerts> => {
      const result = await settled(pf.cell('fleet alerts', { profile, cwd }, async ctx => (await alertsList(ctx, { all: false })).list,
        { timeoutMs: readTimeoutMs }));
      if (result instanceof PfRefusal) return result.code === 'HTTP-404' ? { profile, unsupported: true } : { profile, error: unreadable };
      const alerts = (result.alerts ?? []).map(a => ({ id: a.id, kind: a.kind, subject: a.subject, detail: a.detail, openedAt: a.opened_at }));
      return { profile, alerts };
    }));
    verify();
    json(res, 200, { cells });
    return true;
  };
}
