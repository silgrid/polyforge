// The station the settings tests run against (test/station-fake.ts): the default Cell's file (its AIHub, a [daemon]
// concurrency limit and the Host's [step_tiers] catalog), the repository's built-in lanes as the station's workflows dir,
// and the station rows the settings writes and reads go through — the Cell registry with the runtime facts a station
// reports (machine id, heartbeat, running and pending work), the Cell lifecycle (add, rotate-key, remove) and the reload
// after a configuration write. A file in `dir` steers a row as the tests ask, the way the old fixture pf did:
// - `no-daemon` / `denied`: the registry read fails (DAEMON-503 fixture-daemon-diagnostic);
// - `other-config`: the registry names another config directory;
// - `saved-only`: no engine answers (a Cell add is saved and applied at the next start);
// - `write-failed`: the reload after a configuration write fails (DAEMON-500), so a write's outcome is unknown; a Cell
//   add is not applied and its file is gone;
// - `slow-reload`: the reload takes 6 s, longer than a read's time limit;
// - `pending`: the reload reports the change applies at the next start (`not-running`);
// - `holds-work`: the Host refuses a Cell removal (DAEMON-409);
// - `drains`: a Cell moved to another address keeps draining on its old one (it holds a running job).
// A Cell moved to https://other.example.test is refused as another Hub user's AIHub.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HostSet, normalizeServer, withEnv } from '../src/config/index.ts';
import { fakeStation, ok, refuse } from '../../../apps/workstation/service/test/station-fake.ts';
import type { FakeStation } from '../../../apps/workstation/service/test/station-fake.ts';

/** The default Cell's file: the AIHub, the concurrency limit (0 = unset), the step timeouts, the tiers, its workspaces. */
export type SettingsState = {
  limit?: number; stepTimeout?: string; stallWindow?: string; tiers?: Record<string, readonly string[]>; workspaces?: Record<string, readonly string[]>;
};

export type SettingsStation = FakeStation & {
  /** rewrites the default Cell's file */
  state(state: SettingsState): void;
  /** the registry row the station reports for `profile` (null: as its file says) */
  row(profile: string, row: Record<string, unknown> | null): void;
};

function hostToml(state: SettingsState): string {
  const daemon = [
    ...(state.limit ? [`cell_max_concurrent_jobs = ${state.limit}`] : []),
    ...(state.stepTimeout ? [`step_timeout = ${JSON.stringify(state.stepTimeout)}`] : []),
    ...(state.stallWindow ? [`stall_window = ${JSON.stringify(state.stallWindow)}`] : []),
  ];
  const tiers = Object.entries(state.tiers ?? {}).map(([name, list]) => `${name} = ${JSON.stringify(list)}`);
  return [daemon.length ? `[daemon]\n${daemon.join('\n')}` : '', tiers.length ? `[step_tiers]\n${tiers.join('\n')}` : ''].filter(Boolean).join('\n\n');
}

/**
 * The settings station over `dir` (its steering files) with the Cell files under `configHome` (the XDG_CONFIG_HOME the
 * service itself sees). Initial state: limit 2, tier strong = pi:fixture/swift:high.
 */
export function settingsStation(dir: string, configHome: string, initial: SettingsState = { limit: 2, tiers: { default: ['pi:fixture/swift:high'] } }): SettingsStation {
  const knob = (name: string) => existsSync(join(dir, name));
  const write = (state: SettingsState) => s.cell('default', { server: 'https://hub.example.test:443', apiKey: 'fixture-key', toml: hostToml(state),
    workspaces: state.workspaces });
  const removed = new Map<string, string>();
  const overrides = new Map<string, Record<string, unknown>>();
  /** The named Cells the Host has seen: a removal of any other is an unknown profile. */
  const known = new Set<string>();
  /** The address each named Cell serves, once applied: a file naming another one is an address change. */
  const served = new Map<string, string>();
  const s = fakeStation({ root: dir, configHome, cells: {}, running: () => !knob('saved-only') });
  write(initial);

  const cells = () => withEnv(s.env, () => HostSet.load(''));
  s.route('GET', '/profiles', () => {
    if (knob('no-daemon') || knob('denied')) return refuse('DAEMON-503', 'fixture-daemon-diagnostic');
    const set = cells();
    const limit = set.host.daemon.cellMaxConcurrentJobs;
    const rows: Record<string, unknown>[] = [{
      profile: 'default', file: set.hostPath, state: 'serving', valid: true, server: set.host.server, workspaces: set.host.mapping.workspaces(),
      running: 1, pending: 2, machine_id: 'fixture-id', heartbeat: 'ok', cell_max_concurrent_jobs: limit, max_concurrent: limit || 8,
      api_key: 'fixture-secret',
    }];
    for (const cell of set.cells) {
      known.add(cell.profile);
      const key = cell.cfg?.apiKey ?? '';
      const invalid = key.startsWith('fixture-invalid');
      rows.push({ profile: cell.profile, file: cell.path, server: cell.cfg?.server, valid: true, workspaces: [], machine_id: 'fixture-new-id',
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
    return ok({ dir: knob('other-config') ? dir : set.dir, profiles: rows, index: [] });
  }, 'host');
  s.route('POST', '/profiles', req => {
    const profile = String(req.json()?.profile ?? '');
    if (knob('holds-work')) {
      return refuse('DAEMON-409', `Cell "${profile}" still holds work (job wi_1 (running)) — finish, wrap or cancel it first; nothing was removed`);
    }
    const file = join(s.configDir, profile === 'default' ? 'cli.toml' : `cli-${profile}.toml`);
    if (knob('write-failed')) {
      rmSync(file, { force: true });
      return refuse('DAEMON-500', 'fixture: the Cell could not be applied');
    }
    if (existsSync(file)) {
      const server = cells().cells.find(cell => cell.profile === profile)?.cfg?.server ?? '';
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
  s.route('POST', '/profiles/{profile}/prepare-server', req => {
    const server = String(req.json()?.server ?? '');
    if (server.startsWith('https://other.example.test')) {
      return refuse('DAEMON-409', 'prepare-server: https://other.example.test:443 answers this Cell\'s api_key for another Hub user — nothing was applied');
    }
    return ok({ profile: req.params.profile, server: normalizeServer(server), user: 'usr_root' });
  }, 'host');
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
    return ok({ outcomes: ['[step_tiers]', 'cell_max_concurrent_jobs', 'step_timeout', 'stall_window', 'max_concurrent_jobs', 'max_concurrent_bars', 'bar_load_threshold'].map(key => ({ key, class: 'live', status })) });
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
