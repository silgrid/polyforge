// A file in `dir` steers a row: `no-daemon`/`denied` fail the registry read; `other-config` names another config
// directory; `saved-only`: no engine answers (a Cell add applies at the next start); `write-failed`: the reload after a
// write fails, so its outcome is unknown (a Cell add's file is gone); `slow-reload` takes 6 s, longer than a read's
// time limit; `pending`: the reload answers `not-running`; `holds-work` refuses a Cell removal; `drains`: a moved Cell
// still runs a job on its old address.
// A Cell moved to https://other.example.test is refused as another Hub user's AIHub.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configFile, workspacePlan } from '@polyforge/settings';
import { fakeStation, ok, prepareServer, refuse } from '../station-fake.ts';
import type { FakeStation } from '../station-fake.ts';

/** `limit` 0 = unset. */
export type SettingsState = {
  limit?: number; stepTimeout?: string; stallWindow?: string; tiers?: Record<string, readonly string[]>; workspaces?: Record<string, readonly string[]>;
};

export type SettingsStation = FakeStation & {
  state(state: SettingsState): void;
  /** null: as its file says. */
  row(profile: string, row: Record<string, unknown> | null): void;
};

function hostToml(state: SettingsState): string {
  const host = [
    ...(state.tiers?.default ? [`default_models = ${JSON.stringify(state.tiers.default)}`] : []),
    ...(state.stepTimeout ? [`step_timeout = ${JSON.stringify(state.stepTimeout)}`] : []),
    ...(state.stallWindow ? [`stall_window = ${JSON.stringify(state.stallWindow)}`] : []),
  ];
  return `[host]\n${host.join('\n')}`;
}

/** `configHome` is the XDG_CONFIG_HOME the service itself sees. */
export function settingsStation(dir: string, configHome: string, initial: SettingsState = { limit: 2, tiers: { default: ['pi:fixture/swift:high'] } }): SettingsStation {
  const knob = (name: string) => existsSync(join(dir, name));
  const write = (state: SettingsState) => s.cell('default', { server: 'https://hub.example.test:443', apiKey: 'fixture-key', host: hostToml(state), maxJobs: state.limit,
    workspaces: state.workspaces });
  const removed = new Map<string, string>();
  const overrides = new Map<string, Record<string, unknown>>();
  /** A removal of any other name is an unknown profile. */
  const known = new Set<string>();
  /** A file naming another address is an address change. */
  const served = new Map<string, string>();
  const s = fakeStation({ root: dir, configHome, cells: {}, running: () => !knob('saved-only') });
  write(initial);

  const file = join(s.configDir, 'config.toml');
  const config = configFile(file);
  s.route('GET', '/profiles', () => {
    if (knob('no-daemon') || knob('denied')) return refuse('DAEMON-503', 'fixture-daemon-diagnostic');
    const set = config.runtime();
    const limit = set.hub.default.max_jobs ?? 0;
    const rows: Record<string, unknown>[] = [{
      profile: 'default', file, state: 'serving', valid: true, server: set.hub.default.server, workspaces: workspacePlan(set, 'default').workspaces(),
      running: 1, pending: 2, machine_id: 'fixture-id', heartbeat: 'ok', cell_max_concurrent_jobs: limit, max_concurrent: limit || 8,
      api_key: 'fixture-secret',
    }];
    for (const [profile, hub] of Object.entries(set.hub)) {
      if (profile === 'default') continue;
      known.add(profile);
      const key = hub.api_key ?? '';
      const invalid = key.startsWith('fixture-invalid');
      rows.push({ profile, file, server: hub.server, valid: true, workspaces: [], machine_id: 'fixture-new-id',
        heartbeat: invalid ? `unauthorized: ${key}` : 'ok', state: invalid ? 'degraded' : 'serving',
        execution_disabled: 'no workspace configured', api_key: key });
    }
    for (const [profile, file] of removed) {
      if (rows.some(row => row.profile === profile)) continue;
      const dataDir = `/fixture/data/cells/${profile}`;
      rows.push({ profile, file, state: 'removed', valid: false, reason: `removed (its state dir ${dataDir} is kept)`, workspaces: [], data_dir: dataDir });
    }
    for (const [profile, row] of overrides) {
      const at = rows.findIndex(entry => entry.profile === profile);
      if (at >= 0) rows[at] = { profile, ...row };
      else rows.push({ profile, ...row });
    }
    return ok({ dir: knob('other-config') ? dir : s.configDir, profiles: rows, index: [] });
  }, 'host');
  s.route('POST', '/profiles', async req => {
    const profile = String(req.json()?.profile ?? '');
    if (knob('holds-work')) {
      return refuse('DAEMON-409', `Cell "${profile}" still holds work (job wi_1 (running)) — finish, wrap or cancel it first; nothing was removed`);
    }
    const current = config.read({ hub: profile });
    if (knob('write-failed')) {
      await config.update({ hub: profile }, null, current);
      return refuse('DAEMON-500', 'fixture: the Cell could not be applied');
    }
    if (current.value) {
      const server = current.value.server;
      const before = served.get(profile);
      served.set(profile, server);
      if (known.has(profile) && before !== undefined && before !== server) {
        if (knob('drains')) overrides.set(profile, { file, server: before, valid: true, workspaces: [], state: 'serving', draining: true, running: 1, pending: 0 });
        return ok({ outcomes: [{ key: 'server', class: 'connection-change', status: 'pending-drain', detail: 'pending: the AIHub address change drains' }] });
      }
      known.add(profile);
      removed.delete(profile);
      return ok({ outcomes: [{ key: `cell ${profile}`, class: '', status: 'applied' }] });
    }
    if (!known.has(profile)) return refuse('DAEMON-404', `unknown profile "${profile}": no such Cell`);
    known.delete(profile);
    removed.set(profile, file);
    return ok({ outcomes: [{ key: `cell ${profile}`, class: '', status: 'removed', detail: 'its file is gone; the state dir is kept' }] });
  }, 'host');
  s.route('POST', '/profiles/{profile}/prepare-server', prepareServer, 'host');
  s.route('POST', '/profiles/{profile}/verify-key', req => {
    const key = String(req.json()?.api_key ?? '');
    writeFileSync(join(dir, 'rotate-stdin.log'), `${existsSync(join(dir, 'rotate-stdin.log')) ? readFileSync(join(dir, 'rotate-stdin.log'), 'utf8') : ''}${key}\n`);
    if (key === 'fixture-other-user') return refuse('DAEMON-409', 'verify-key: the new api_key belongs to another Hub user — nothing was changed');
    if (key === 'fixture-no-daemon') return refuse('DAEMON-410', 'cell rotate-key: no daemon answers, nothing was written');
    return ok({ user: 'usr_root' });
  }, 'host');
  const reload = async () => {
    if (knob('write-failed')) return refuse('DAEMON-500', 'fixture: the reload failed');
    if (knob('slow-reload')) await delay(6000);
    const status = knob('pending') ? 'not-running' : 'applied';
    return ok({ outcomes: ['default_models', 'max_jobs', 'step_timeout', 'stall_window', 'host.max_jobs', 'max_tasks', 'heavy_slots'].map(key => ({ key, class: 'live', status })) });
  };
  s.route('POST', '/config/reload', reload, 'host');
  s.route('POST', '/config/reload', reload, 'cell');
  return Object.assign(s, {
    state: write,
    row(profile: string, row: Record<string, unknown> | null) {
      if (row) overrides.set(profile, row);
      else overrides.delete(profile);
    },
  });
}
