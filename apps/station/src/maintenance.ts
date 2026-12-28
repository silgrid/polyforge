import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DebugHolds, MaintenanceHold } from '@polyforge/contract';
import type { createGitHub } from '@polyforge/host/station';
import type { createHarnessAccounts, createHarnesses, Sessions } from '@polyforge/session/service';
import type { WorkspaceShell } from './faces/files.ts';
import type { PageCall } from './faces/page.ts';
import { HttpError, json, readJson } from './http.ts';

const maintenanceLeaseMs = 60_000;

/** A maintenance hold in the refusal's own words: `containers`, `session <id> (turn+runtimeBusy)`. */
const holdName = (hold: MaintenanceHold) => hold.item === 'session' ? `session ${hold.sessionId} (${hold.holds.join('+')})` : hold.item;

/** A route for the 调试 panel: its first two segments after /api/, any other than a plain word read as `:id`. */
export function writeRoute(path: string): string {
  const [, api, ...rest] = path.split('/');
  if (api !== 'api') return 'other';
  return ['/api', ...rest.slice(0, 2).map(part => /^[a-z][a-z0-9-]{0,31}$/.test(part) ? part : ':id')].join('/');
}

export function createMaintenance({ harnesses, workspaceShell, harnessAccounts, github, hosts, authorizeRequest }: {
  harnesses: Pick<ReturnType<typeof createHarnesses>, 'busy'>;
  workspaceShell: Pick<WorkspaceShell, 'busy'>;
  harnessAccounts: Pick<ReturnType<typeof createHarnessAccounts>, 'busy'>;
  github: Pick<ReturnType<typeof createGitHub>, 'busy'>;
  hosts: Sessions['hosts'];
  authorizeRequest(token: string): void;
}) {
  // Admitted and not answered yet: they hold off maintenance.
  const writes = new Set<{ route: string; since: number }>();
  let maintenance: { owner: string; expiresAt: number } | undefined;

  /** Read synchronously by the 调试 panel and maintenance. */
  function hostHolds(): DebugHolds {
    let oldest: { route: string; since: number } | null = null;
    for (const write of writes) if (!oldest || write.since < oldest.since) oldest = write;
    return {
      writes: { count: writes.size, oldest: oldest && { ...oldest } },
      harnesses: harnesses.busy, terminals: workspaceShell.busy, accounts: harnessAccounts.busy, github: github.busy,
    };
  }

  /** Only the session hosts already made. */
  function maintenanceHolds(): MaintenanceHold[] {
    const { writes: inFlight, ...flags } = hostHolds();
    const held: MaintenanceHold[] = inFlight.count ? [{ item: 'writes' }] : [];
    for (const [item, on] of Object.entries(flags) as [Exclude<MaintenanceHold['item'], 'session' | 'writes'>, boolean][]) {
      if (on) held.push({ item });
    }
    for (const [sessionId, host] of hosts) {
      const holds = host.holds();
      if (holds.length) held.push({ item: 'session', sessionId, holds });
    }
    return held;
  }

  function currentMaintenance() {
    if (maintenance && performance.now() >= maintenance.expiresAt) maintenance = undefined;
    return maintenance;
  }

  async function changeMaintenance(req: IncomingMessage, res: ServerResponse, url: URL, token: string, origin: URL) {
    if (req.headers.origin !== origin.origin) throw new HttpError(403, 'Workstation Origin required.');
    if (url.search) throw new HttpError(400, 'Maintenance does not accept query parameters.');
    const input = await readJson(req, 256);
    if (Object.keys(input).length !== 1 || (input.action !== 'enter' && input.action !== 'leave')) {
      throw new HttpError(400, 'Expected maintenance action enter or leave.');
    }
    authorizeRequest(token);
    const lease = currentMaintenance();
    if (lease && lease.owner !== token) throw new HttpError(409, 'Workstation maintenance is already in progress.');
    if (input.action === 'leave') {
      maintenance = undefined;
      return json(res, 200, { maintenance: false });
    }
    // From the holds read to the lease taken nothing awaits, so no write is admitted in between.
    if (!lease) {
      const busy = maintenanceHolds();
      if (busy.length) throw new HttpError(409, `Workstation is busy: ${busy.map(holdName).join(', ')}.`, { busy });
    }
    maintenance = { owner: token, expiresAt: performance.now() + maintenanceLeaseMs };
    return json(res, 200, { maintenance: true });
  }

  async function maintenancePage({ req, res, url, token, origin }: PageCall) {
    return changeMaintenance(req, res, url, token, origin);
  }

  return { writes, hostHolds, currentMaintenance, maintenancePage,
    held: () => maintenance !== undefined && performance.now() < maintenance.expiresAt };
}
