// A station in this process: the real Router with fake handlers on the rows the pf library calls, and a fake AIHub
// behind its /aihub proxy. The service's own Pf runs against it, so a test drives the real pf library ops and checks
// the requests they made. Nothing reads this machine's HOME or config, and nothing listens on a socket.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { EngineResponse } from '@polyforge/contract/host';
import { configFile, indexOf, normalizeServer, workspacePlan } from '@polyforge/settings';
import { answerError, answerJSON } from '@polyforge/contract/host';
import { Router } from '@polyforge/identity';
import type { RouteRequest, Scope } from '@polyforge/contract/host';
import { assembleCalls } from '../src/assemble.ts';
import type { Pf } from '@polyforge/contract/host';

/**
 * The nearest workflows/ holding the develop lane above the working directory. Found without import.meta: the
 * Playwright specs load this file as CommonJS.
 */
export const builtinLanes = (() => {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'workflows', 'develop', 'LANE.md'))) return join(dir, 'workflows');
    if (dirname(dir) === dir) return '';
  }
})();

export type FakeRequest = {
  /** '' = the Host face, or the default Cell without a stamp. */
  profile: string;
  method: string;
  path: string;
  query: URLSearchParams;
  rawQuery: string;
  params: Readonly<Record<string, string>>;
  headers: Readonly<Record<string, string>>;
  body: string;
  /** undefined when the body is no JSON. */
  json(): any;
};

export type FakeReply = EngineResponse | { status?: number; json?: unknown; text?: string } | { refuse: string; detail: string; extra?: unknown; status?: number };
export type FakeHandler = (req: FakeRequest) => FakeReply | undefined | Promise<FakeReply | undefined>;

export const ok = (json: unknown, status = 200): FakeReply => ({ status, json });
/** `status` defaults to the code's own. */
export const refuse = (code: string, detail: string, extra?: unknown, status?: number): FakeReply => ({ refuse: code, detail, extra, status });

function response(reply: FakeReply): EngineResponse {
  if ('body' in reply && 'headers' in reply) return reply;
  if ('refuse' in reply) {
    if (reply.extra === undefined && reply.status === undefined) return answerError(reply.refuse, reply.detail);
    const status = reply.status ?? (Number(/-(\d{3})$/.exec(reply.refuse)?.[1]) || 500);
    return answerJSON(status, JSON.stringify({ code: reply.refuse, detail: reply.detail, ...(reply.extra !== undefined ? { extra: reply.extra } : {}) }));
  }
  if (reply.text !== undefined) return { status: reply.status ?? 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from(reply.text) };
  return answerJSON(reply.status ?? 200, JSON.stringify(reply.json ?? null));
}

export type FakeCell = { server?: string; apiKey?: string; userId?: string; workspaces?: Record<string, readonly string[]>; maxJobs?: number; host?: string };

export interface FakeStation {
  readonly pf: Pf;
  readonly router: Router;
  readonly root: string;
  readonly home: string;
  readonly configDir: string;
  readonly env: Record<string, string>;
  /** One line per request: `<profile>|<METHOD> <path>[?<query>][ <body>]`. */
  readonly seen: string[];
  /** Each was answered 500 FAKE-500. */
  readonly unanswered: string[];
  /** In `path`, `{x}` matches one segment, `{x...}` the rest; the latest registration wins. */
  hub(method: string, path: string, answer: FakeHandler | FakeReply): void;
  /**
   * The latest registration wins. `scope` narrows it to one face: 'host' a request without a Cell, 'cell' one that
   * names a Cell (GET /status and POST /config/reload serve both, as the station's one row does).
   */
  route(method: string, path: string, answer: FakeHandler | FakeReply, scope?: Scope): void;
  cell(profile: string, cell: FakeCell): void;
  /** Fields the registry reports over what the Cell's file says; null: as its file says. */
  patch(profile: string, fields: Record<string, unknown> | null): void;
  /** Each call that needs the engine then refuses DAEMON-410, `reason` the page's cause. */
  down(reason?: string): void;
  up(): void;
  reset(): void;
  close(): void;
}

const engineRows: [string, string, Scope][] = [
  ['GET', '/profiles', 'host'], ['POST', '/profiles', 'host'], ['POST', '/profiles/{profile}/verify-key', 'host'],
  ['POST', '/profiles/{profile}/prepare-server', 'host'],
  ['GET', '/status', 'host'], ['POST', '/config/reload', 'host'],
  ['POST', '/config/check', 'cell'], ['GET', '/jobs/{wi}/watch', 'cell'], ['GET', '/jobs/{wi}/transcript', 'cell'],
  ['GET', '/jobs/{wi}/overrides', 'cell'], ['POST', '/jobs/{wi}/overrides', 'cell'], ['POST', '/jobs/{wi}/answer', 'cell'],
  ['GET', '/task/list', 'cell'], ['GET', '/task/show/{id}', 'cell'], ['POST', '/jobs/{wi}/claim', 'cell'],
  ['POST', '/lane-analysis', 'cell'], ['GET', '/lane-analysis', 'cell'], ['GET', '/lane-analysis/{id}', 'cell'],
];

function pattern(path: string): RegExp {
  return new RegExp(`^${path.split('/').map(part => /^\{[^}]+\.\.\.\}$/.test(part) ? '.+' : /^\{[^}]+\}$/.test(part) ? '[^/]+'
    : part.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('/')}$`);
}

export function fixtureConfig(cells: Record<string, FakeCell>, folders: Record<string, string> = {}) {
  const lines = [cells.default?.host ?? ''];
  const dirs = new Map(Object.entries(folders));
  for (const [profile, cell] of Object.entries(cells)) {
    lines.push(`[hub.${JSON.stringify(profile)}]`, `server = ${JSON.stringify(cell.server ?? 'http://hub.invalid:1')}`,
      `api_key = ${JSON.stringify(cell.apiKey ?? 'fixture-key')}`);
    if (cell.userId) lines.push(`user_id = ${JSON.stringify(cell.userId)}`);
    if (cell.maxJobs) lines.push(`max_jobs = ${cell.maxJobs}`);
    for (const path of Object.keys(cell.workspaces ?? {})) if (!dirs.has(path)) dirs.set(path, basename(path));
  }
  for (const [path, name] of dirs) {
    const table = `workspace.${JSON.stringify(path)}`;
    lines.push(`[${table}]`, `name = ${JSON.stringify(name)}`);
    for (const [profile, cell] of Object.entries(cells)) for (const project of cell.workspaces?.[path] ?? []) {
      lines.push(`[${table}.project.${JSON.stringify(project)}]`, `hub = ${JSON.stringify(profile)}`);
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Defaults: a default Cell with no workspace, a new temporary `root` that close removes, `configHome` at
 * <root>/home/.config, `running` until down().
 */
export function fakeStation(options: { cells?: Record<string, FakeCell>; root?: string; configHome?: string; running?: () => boolean } = {}): FakeStation {
  const root = options.root ?? realpathSync(mkdtempSync(join(tmpdir(), 'station-fake-')));
  const home = join(root, 'home');
  const configHome = options.configHome ?? join(home, '.config');
  const configDir = join(configHome, 'polyforge');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(root, 'data'), { recursive: true });
  const env = { HOME: home, XDG_CONFIG_HOME: configHome, POLYFORGE_CONFIG_DIR: configDir,
    POLYFORGE_DATA_DIR: join(root, 'data'), PF_DAEMON_SOCKET: join(root, 'no-socket', 'station.sock'),
    PATH: process.env.PATH ?? '/usr/bin:/bin' };
  const seen: string[] = [];
  const unanswered: string[] = [];
  const hubAnswers: { method: string; path: RegExp; answer: FakeHandler | FakeReply }[] = [];
  const rowAnswers = new Map<string, FakeHandler | FakeReply>();
  const patches = new Map<string, Record<string, unknown>>();
  let running = true;
  let reason: string | undefined;

  const file = join(configDir, 'config.toml');
  const cells = { ...options.cells ?? { default: {} } };
  const writeCell = (profile: string, cell: FakeCell) => {
    cells[profile] = cell;
    writeFileSync(file, fixtureConfig(cells), { mode: 0o600 });
  };
  writeFileSync(file, fixtureConfig(cells), { mode: 0o600 });

  const registry = () => {
    const doc = configFile(file).read();
    const index = [];
    const profiles = [];
    for (const profile of new Set(['default', ...Object.keys(doc.hub).sort()])) {
      const mapping = workspacePlan(doc, profile);
      profiles.push({ profile, file, state: 'serving', valid: true, server: doc.hub[profile]?.server,
        workspaces: mapping.workspaces(), running: 0, pending: 0, pending_change: '', heartbeat: 'ok', machine_id: `machine-${profile}`,
        ...patches.get(profile) });
      index.push(...indexOf(profile, mapping));
    }
    return { dir: configDir, profiles, index };
  };
  const defaults: Record<string, FakeHandler> = {
    'GET /profiles': () => ok(registry()),
    'POST /profiles': req => {
      const profile = String(req.json()?.profile ?? '');
      const gone = !configFile(file).read({ hub: profile }).value;
      return ok({ outcomes: [{ key: `cell ${profile}`, class: '', status: gone ? 'removed' : 'applied' }] });
    },
    'POST /profiles/{profile}/verify-key': () => ok({ user: 'usr_owner' }),
    'GET /status': () => ok({ version: 'dev', daemon_id: 'fake-station', workflows_dir: builtinLanes, custom_workflows_dir: join(root, 'custom-workflows'), queue: {}, jobs: [] }),
    'POST /config/reload': () => ok({ outcomes: [] }),
    'POST /config/check': () => ok({}),
  };

  async function serve(req: RouteRequest, answer: FakeHandler | FakeReply | undefined, fallback: () => FakeReply): Promise<EngineResponse> {
    const body = Buffer.from(req.body).toString('utf8');
    const profile = req.identity.kind === 'user' ? req.identity.profile : '?';
    const view: FakeRequest = {
      profile, method: req.method, path: req.path, query: new URLSearchParams(req.rawQuery), rawQuery: req.rawQuery, params: req.params,
      headers: req.headers, body, json: () => body ? JSON.parse(body) : undefined,
    };
    const reply = typeof answer === 'function' ? await answer(view) : answer;
    return response(reply ?? fallback());
  }

  const router = new Router({ hubs: { resolve: profile => ({ profile }) } });
  for (const [method, path, scope] of engineRows) {
    router.registerRoute(method, path, scope, async req => {
      const at = `${req.method} ${path}`;
      // pf-station's Host rows resolve the Cell themselves.
      const face = req.identity.kind === 'user' && req.identity.profile !== '' ? 'cell' : 'host';
      seen.push(`${req.identity.kind === 'user' ? req.identity.profile : '?'}|${req.method} ${req.path}${req.rawQuery ? `?${req.rawQuery}` : ''}` +
        `${req.body.length ? ` ${Buffer.from(req.body).toString('utf8')}` : ''}`);
      return serve(req, rowAnswers.get(`${face} ${at}`) ?? rowAnswers.get(at) ?? defaults[at],
        () => refuse('DAEMON-404', `fake station: no answer for ${at}`));
    });
  }
  router.registerRoute('', '/aihub/{path...}', 'host', async req => {
    const path = `/${req.params.path}`;
    const line = `${req.identity.kind === 'user' ? req.identity.profile : '?'}|${req.method} /aihub${path}${req.rawQuery ? `?${req.rawQuery}` : ''}` +
      `${req.body.length ? ` ${Buffer.from(req.body).toString('utf8')}` : ''}`;
    seen.push(line);
    const found = hubAnswers.findLast(entry => entry.method === req.method && entry.path.test(path));
    return serve({ ...req, path } as RouteRequest, found?.answer, () => {
      unanswered.push(line);
      return refuse('FAKE-500', `fake AIHub: no answer for ${req.method} ${path}`);
    });
  });

  return {
    pf: assembleCalls({ engine: () => running && (options.running?.() ?? true) ? router : null, down: () => reason, env }),
    router, root, home, configDir, env, seen, unanswered,
    hub(method, path, answer) { hubAnswers.push({ method, path: pattern(path), answer }); },
    route(method, path, answer, scope) { rowAnswers.set(`${scope ? `${scope} ` : ''}${method} ${path}`, answer); },
    cell: writeCell,
    patch(profile, fields) { if (fields) patches.set(profile, fields); else patches.delete(profile); },
    down(why) { running = false; reason = why; },
    up() { running = true; reason = undefined; },
    reset() { seen.length = 0; unanswered.length = 0; },
    close() { if (!options.root) rmSync(root, { recursive: true, force: true }); },
  };
}

export const prepareServer: FakeHandler = req => {
  const server = String(req.json()?.server ?? '');
  if (server.startsWith('https://other.example.test')) {
    return refuse('DAEMON-409', 'prepare-server: https://other.example.test:443 answers this Cell\'s api_key for another Hub user — nothing was applied');
  }
  return ok({ profile: req.params.profile, server: normalizeServer(server), user: 'usr_root' });
};
