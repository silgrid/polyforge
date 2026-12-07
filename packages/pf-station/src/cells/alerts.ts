// alerts.ts — the Cell's alert patrol: every minute it reads its AIHub (settings, machines, live view, open records),
// judges the conditions (@polyforge/pf-core/alerts) and opens or clears records; AIHub keeps one open record per key
// and posts the team message on the request that changed it, so every admin host may patrol at once.
//
// The Cell's setInterval is the patrol's only trigger until the schedules contract lands; the patrol then becomes a
// built-in schedule calling look(), and that timer goes.

import type { api } from '@polyforge/pf-core/contract';
import { evaluateAlerts, newAlertMemory } from '@polyforge/pf-core/alerts';
import { AihubError } from '@polyforge/pf-core/aihub';
import { errorText } from '@polyforge/pf-core/errors';

/** How often the Cell looks. */
export const AlertLookEveryMs = 60_000;
/** How long a patrol that cannot run here (not an admin's key, an AIHub without the routes) waits before trying again. */
export const AlertPauseMs = 3600_000;

/** The AIHub calls a look makes (the Cell's own client). */
export interface AlertHub {
  alertSettings(): Promise<api.AlertSettings>;
  listMachines(): Promise<api.MachinesList>;
  fleetLive(q: { project?: string; mine?: string; machine?: string }): Promise<api.FleetLive>;
  alerts(all: boolean): Promise<api.AlertsList>;
  openAlert(req: api.AlertOpen): Promise<api.AlertChange>;
  clearAlert(id: string, req: api.AlertClear): Promise<api.AlertChange>;
}

export class AlertPatrol {
  readonly #hub: AlertHub;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly #mem = newAlertMemory();
  #looking = false;
  #pausedUntil = 0;
  #failures = 0;

  constructor(hub: AlertHub, log: (line: string) => void, now: () => number = Date.now) {
    this.#hub = hub;
    this.#log = log;
    this.#now = now;
  }

  /** One look; a look still running or a pause makes it a no-op. Never rejects. */
  async look(): Promise<void> {
    if (this.#looking || this.#now() < this.#pausedUntil) return;
    this.#looking = true;
    try {
      await this.#look();
      if (this.#failures > 0) this.#log(`daemon: alert patrol recovered after ${this.#failures} failed looks`);
      this.#failures = 0;
    } catch (err) {
      const pause = pauseReason(err);
      if (pause !== '') {
        this.#pausedUntil = this.#now() + AlertPauseMs;
        this.#log(`daemon: alert patrol paused for 1h: ${pause}`);
      } else if (this.#failures++ === 0) {
        this.#log(`daemon: alert patrol: look failed (${errorText(err)}); retrying every minute`);
      }
    } finally {
      this.#looking = false;
    }
  }

  async #look(): Promise<void> {
    const settings = await this.#hub.alertSettings();
    if (settings.machine_lost_minutes <= 0 && settings.rate_limit_minutes <= 0) return;
    const machines = (await this.#hub.listMachines()).machines ?? [];
    const live = await this.#hub.fleetLive({});
    const open = (await this.#hub.alerts(false)).alerts ?? [];
    const plan = evaluateAlerts({ settings, machines, live, open, nowMs: this.#now() }, this.#mem);
    for (const req of plan.open) {
      const res = await this.#hub.openAlert(req);
      if (res.changed) this.#log(`daemon: alert opened ${res.alert.key} (${messageNote(res)})`);
    }
    for (const { alert, message } of plan.clear) {
      const res = await this.#hub.clearAlert(alert.id, { message });
      if (res.changed) this.#log(`daemon: alert cleared ${res.alert.key}${res.message_skipped ? ` (no team message: ${res.message_skipped})` : ''}`);
    }
  }
}

function messageNote(res: api.AlertChange): string {
  return res.message_id ? `team message ${res.message_id}` : `no team message: ${res.message_skipped ?? 'none asked'}`;
}

/** Why a failed look means the patrol cannot run here at all ("" = a passing failure). */
function pauseReason(err: unknown): string {
  if (!(err instanceof AihubError)) return '';
  if (err.code === 'AUTH-403') return 'this host\'s AIHub key is not an admin\'s (only admins\' hosts patrol)';
  if (err.code === 'HTTP-404') return 'this AIHub has no alert routes (it predates them)';
  return '';
}
