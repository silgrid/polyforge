import type { ServerResponse } from 'node:http';

// The workstation service's one way to use pf (polyforge#286 dev.29 F1): a typed call (PfCall) the station runs in its
// own process against the pf library's ops and its engine's routes (pf-direct.ts) — no pf process, no socket. Its
// answer keeps the shape a `pf --json` run had (PfResult): the JSON document pf would print, or pf's refusal with the
// `--json` error envelope's code, detail and extra. Every call's equivalent command line is pfArgv(call): what an
// operator types to reproduce it in a terminal, and what the failure details show.

const maxDetail = 2000;
/** A `refused` result's detail when pf did not answer within its time limit (`timedOut`). */
export const pfTimedOut = 'pf 未在时限内返回。';
/** Where pf finds its CLI config (the host's Cells), its data dir and its daemon socket; the browser terminal gets them too. */
export const pfConfigEnvironment = ['XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'PF_DAEMON_SOCKET'] as const;
/** The only environment pf sees: its config, data dir and daemon socket — never a service secret. */
const pfEnvironment = ['PATH', 'HOME', ...pfConfigEnvironment] as const;

export function pfEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(pfEnvironment.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}

/**
 * One pf call's outcome.
 * - `json`: pf answered a JSON document (what `pf --json` prints on stdout).
 * - `refused`: pf did not succeed. `code`/`detail` come from the `--json` error envelope (`{"code":"DAEMON-409",
 *   "detail":"…","extra":{…}}`), else from pf's one-line error (local checks carry no code). With an envelope, `extra`
 *   is its `extra` object as is (e.g. `pf answer`'s DAEMON-409 with a `WAKE_*` reason: the answer was recorded, only the
 *   wake-up failed) and `context` the lines pf said before it, joined with "\n" (some verbs add a context line ahead of
 *   the envelope). `exit` is pf's exit status (1 client-class, 2 server-class or usage); `null` when the call did not
 *   finish — it ran out of time (`timedOut`) — so a write's outcome is unknown. `value` is the JSON a failing call still
 *   answered (e.g. `workflows validate` reports `ok:false` with exit 1).
 */
export type PfResult =
  | { kind: 'json'; value: unknown }
  | { kind: 'refused'; code?: string; detail: string; exit: number | null; value?: unknown;
      context?: string; extra?: Record<string, unknown>; timedOut?: true };

export type PfRefusal = Extract<PfResult, { kind: 'refused' }>;

/** A refusal pf itself reported: it ran, exited 1 and declined (a typed code, or a local check); nothing was written. */
export function declined(result: PfResult): result is PfRefusal & { exit: 1 } {
  return result.kind === 'refused' && result.exit === 1;
}

/** pf's words for a refusal on one line: `<code>: <detail>`, or the detail alone without a code; '' when pf said nothing. */
export function pfReason(result: PfRefusal): string {
  const detail = result.detail.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  return result.code && detail ? `${result.code}: ${detail}` : detail;
}

/** A project repo as `pf projects patch --repos-json` takes it. */
export type PfRepo = { name: string; url: string; description?: string };

/** Which steps a transcript page reads (`pf watch <wi> --transcript …`); absent values are not sent. */
export type PfTranscriptSelection = { step?: string; round?: string; spawn?: string; after?: string; limit?: string };

/** One override write (`pf override <wi> --step=<s> …`): exactly one action. */
export type PfOverrideAction = { skip: true } | { unskip: true } | { clearModels: true } | { models: string };

/**
 * Every pf call the service makes. `profile` names the Cell a Cell-scoped call goes to; the Host-scope calls (the Cell
 * registry and its lifecycle, the Host file, the lanes, the version) name none.
 */
export type PfCall =
  // the Host: its Cells (the station's GET /profiles and the cell ops; O-a: no `pf cell` CLI verb any more)
  | { verb: 'cell list' }
  | { verb: 'cell add'; profile: string; server: string; modelSource: string; apiKey: string }
  | { verb: 'cell rotate-key'; profile: string; apiKey: string }
  | { verb: 'cell remove'; profile: string }
  // the Host file and the Cell files
  | { verb: 'config list'; profile: string } | { verb: 'config list'; host: true }
  | { verb: 'config get'; profile: string; key: string }
  | { verb: 'config set'; profile?: string; host?: true; key: string; value: string; workspace?: string; expectHash?: string }
  | { verb: 'config unset'; profile?: string; host?: true; key: string; workspace?: string; expectHash?: string }
  | { verb: 'init'; profile?: string; path: string }
  | { verb: 'version' }
  // the lanes
  | { verb: 'workflows'; cwd: string }
  | { verb: 'workflows validate'; workspace: string } | { verb: 'workflows validate'; lane: string }
  | { verb: 'workflows check'; lane: string; cwd: string }
  | { verb: 'workflows show'; lane: string; cwd: string }
  | { verb: 'workflows simulate'; lane: string; scenario?: string; auto: boolean }
  // one Cell's AIHub business (through the station's /aihub proxy)
  | { verb: 'whoami'; profile: string }
  | { verb: 'projects list'; profile: string; showDeactivated?: true }
  | { verb: 'projects get'; profile: string; project: string }
  | { verb: 'projects create'; profile: string; name: string; description?: string }
  | { verb: 'projects members add' | 'projects members set-role'; profile: string; project: string; user: string; role: string }
  | { verb: 'projects members remove'; profile: string; project: string; user: string }
  | { verb: 'projects patch'; profile: string; project: string; repos: readonly PfRepo[] }
  | { verb: 'users search'; profile: string; text: string }
  | { verb: 'msg contacts'; profile: string }
  | { verb: 'msg list'; profile: string }
  | { verb: 'msg history'; profile: string; conversation: string; before: string; limit: number }
  | { verb: 'msg ack'; profile: string; conversation: string; seq: number }
  | { verb: 'msg send'; profile: string; to: string; text: string } | { verb: 'msg send'; profile: string; conversation: string; text: string }
  | { verb: 'msg group create'; profile: string; name: string; members: readonly string[] }
  | { verb: 'msg group delete'; profile: string; conversation: string }
  | { verb: 'recall'; profile: string; project: string; limit: number; sort?: 'updated'; after?: string; query?: string }
  | { verb: 'memory show'; profile: string; id: string }
  | { verb: 'queue'; profile: string; project: string; status?: string; limit: number; after?: string }
  | { verb: 'file show'; profile: string; ref: string }
  | { verb: 'file create'; profile: string; project: string; goal: string; bundle?: string; content: string }
  // one Cell's engine (the station's routes)
  | { verb: 'watch'; profile: string; wi: string }
  | { verb: 'watch transcript'; profile: string; wi: string; selection: PfTranscriptSelection }
  | { verb: 'ops status'; profile: string }
  | { verb: 'task list'; profile: string }
  | { verb: 'task show'; profile: string; id: string }
  | { verb: 'override'; profile: string; wi: string }
  | { verb: 'override write'; profile: string; wi: string; step: string; action: PfOverrideAction }
  | { verb: 'answer'; profile: string; wi: string; text: string };

/** The equivalent `pf` command line of a call (without `pf`): its Cell, `--json`, the verb and its flags. Never a secret. */
export function pfArgv(call: PfCall): string[] {
  const cell = (profile: string) => ['--profile', profile, '--json'];
  const config = (c: Extract<PfCall, { verb: 'config set' | 'config unset' }>, rest: string[]) => [
    ...(c.profile ? cell(c.profile) : ['--json']), 'config', ...rest, ...(c.host ? ['--host'] : []),
    ...(c.workspace ? ['--workspace', c.workspace] : []), ...(c.expectHash ? ['--expect-hash', c.expectHash] : [])];
  switch (call.verb) {
    case 'cell list': return ['--json', 'cell', 'list'];
    case 'cell add': return ['--json', 'cell', 'add', call.profile, '--server', call.server, '--model-source', call.modelSource];
    case 'cell rotate-key': return ['--json', 'cell', 'rotate-key', call.profile];
    case 'cell remove': return ['--json', 'cell', 'remove', call.profile];
    case 'config list': return 'host' in call ? ['--json', 'config', 'list', '--host'] : [...cell(call.profile), 'config', 'list'];
    case 'config get': return [...cell(call.profile), 'config', 'get', call.key];
    case 'config set': return config(call, ['set', call.key, call.value]);
    case 'config unset': return config(call, ['unset', call.key]);
    case 'init': return [...(call.profile ? cell(call.profile) : ['--json']), 'init', call.path];
    case 'version': return ['--json', 'version'];
    case 'workflows': return ['--json', 'workflows', '--cwd', call.cwd];
    case 'workflows validate': return ['--json', 'workflows', 'validate', ...'workspace' in call ? ['--workspace', call.workspace] : [call.lane]];
    case 'workflows check': return ['--json', 'workflows', 'check', call.lane, '--cwd', call.cwd];
    case 'workflows show': return ['--json', 'workflows', 'show', call.lane, '--cwd', call.cwd];
    case 'workflows simulate':
      return ['--json', 'workflows', 'simulate', call.lane, ...(call.scenario ? ['--scenario', call.scenario] : []), ...(call.auto ? ['--auto'] : [])];
    case 'whoami': return [...cell(call.profile), 'whoami'];
    case 'projects list': return [...cell(call.profile), 'projects', 'list', ...(call.showDeactivated ? ['--show-deactivated'] : [])];
    case 'projects get': return [...cell(call.profile), 'projects', 'get', call.project];
    case 'projects create':
      return [...cell(call.profile), 'projects', 'create', `--name=${call.name}`, ...(call.description ? [`--description=${call.description}`] : [])];
    case 'projects members add': case 'projects members set-role':
      return [...cell(call.profile), ...call.verb.split(' '), call.project, `--user=${call.user}`, `--role=${call.role}`];
    case 'projects members remove': return [...cell(call.profile), 'projects', 'members', 'remove', call.project, `--user=${call.user}`];
    case 'projects patch': return [...cell(call.profile), 'projects', 'patch', call.project, '--repos-json=-'];
    case 'users search': return [...cell(call.profile), 'users', 'search', call.text];
    case 'msg contacts': return [...cell(call.profile), 'msg', 'contacts'];
    case 'msg list': return [...cell(call.profile), 'msg', 'list'];
    case 'msg history':
      return [...cell(call.profile), 'msg', 'list', '--conversation', call.conversation, '--before', call.before, '--limit', String(call.limit)];
    case 'msg ack': return [...cell(call.profile), 'msg', 'ack', call.conversation, '--seq', String(call.seq)];
    case 'msg send':
      return [...cell(call.profile), 'msg', 'send', ...'to' in call ? ['--to', call.to] : ['--conversation', call.conversation], '--text', call.text];
    case 'msg group create':
      return [...cell(call.profile), 'msg', 'group', 'create', '--name', call.name, ...call.members.flatMap(member => ['--member', member])];
    case 'msg group delete': return [...cell(call.profile), 'msg', 'group', 'delete', call.conversation];
    case 'recall':
      return [...cell(call.profile), 'recall', '--project', call.project, '--limit', String(call.limit), ...(call.sort ? ['--sort', call.sort] : []),
        ...(call.after ? ['--after', call.after] : []), ...(call.query !== undefined ? [call.query] : [])];
    case 'memory show': return [...cell(call.profile), 'memory', 'show', call.id];
    case 'queue':
      return [...cell(call.profile), 'queue', '--project', call.project, '--summary', ...(call.status ? ['--status', call.status] : []),
        '--limit', String(call.limit), ...(call.after ? ['--after', call.after] : [])];
    case 'file show': return [...cell(call.profile), 'file', 'show', call.ref];
    case 'file create':
      return [...cell(call.profile), 'file', 'create', `--project=${call.project}`, `--goal=${call.goal}`,
        ...(call.bundle ? [`--bundle=${call.bundle}`] : []), '--content=-'];
    case 'watch': return [...cell(call.profile), 'watch', call.wi, '--once'];
    case 'watch transcript': {
      const s = call.selection;
      return [...cell(call.profile), 'watch', call.wi, '--transcript', ...(s.step !== undefined ? ['--step', s.step] : []),
        ...(['round', 'spawn', 'after', 'limit'] as const).flatMap(key => s[key] !== undefined ? [`--${key}`, s[key]] : [])];
    }
    case 'ops status': return [...cell(call.profile), 'ops', 'status'];
    case 'task list': return [...cell(call.profile), 'task', 'list'];
    case 'task show': return [...cell(call.profile), 'task', 'show', call.id];
    case 'override': return [...cell(call.profile), 'override', call.wi];
    case 'override write': {
      const a = call.action;
      const flag = 'skip' in a ? '--skip' : 'unskip' in a ? '--unskip' : 'clearModels' in a ? '--clear-models' : `--models=${a.models}`;
      return [...cell(call.profile), 'override', call.wi, `--step=${call.step}`, flag];
    }
    case 'answer': return [...cell(call.profile), 'answer', call.wi, `--text=${call.text}`];
  }
}

/** What the call's command line reads on stdin (a body, a repo list, an api key), and the secret among it to redact. */
export function pfStdin(call: PfCall): { stdin?: string; secret?: string } {
  switch (call.verb) {
    case 'cell add': case 'cell rotate-key': return { stdin: `${call.apiKey}\n`, secret: call.apiKey };
    case 'projects patch': return { stdin: JSON.stringify(call.repos) };
    case 'file create': return { stdin: call.content };
    default: return {};
  }
}

/**
 * `cwd`: the directory the call runs in (a workspace for the lane and init calls). `timeoutMs` (default 10 s): past it
 * the call answers `timedOut` and its requests are aborted. `signal`: while the call waits for a slot, its abort takes it
 * out of the queue (pf.call rejects with the signal's reason and nothing runs); once it started, it runs to its end.
 * Pass it only for a call its request alone waits for (requestAborted), never for a read other requests share.
 */
export type PfCallOptions = { cwd: string; timeoutMs?: number; signal?: AbortSignal };

/** The station's pf. */
export interface Pf {
  call(call: PfCall, options: PfCallOptions): Promise<PfResult>;
}

/** Runs one call to its answer within `timeoutMs`; `deadline` aborts when the time is up. */
export type PfExecutor = (call: PfCall, options: { cwd: string; timeoutMs: number; deadline: AbortSignal }) => Promise<PfResult>;

/**
 * At most this many pf calls run at once across the whole service: every call goes through one Pf, and the callers'
 * own limits (a list merges its pairs four at a time) still apply inside it. A call over the limit waits for a slot in
 * arrival order — it is queued, never refused — and its time limit counts only once it started. A waiting call whose
 * signal aborts (its request ended) leaves the queue.
 */
export const pfConcurrency = 8;

/** A Pf over `execute`: the service-wide slots, the abort of a waiting call, the time limit. */
export function createPf(execute: PfExecutor): Pf {
  let running = 0;
  const waiting: (() => void)[] = [];

  function acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (running < pfConcurrency) {
      running++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const turn = () => {
        signal?.removeEventListener('abort', leave);
        resolve();
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(turn), 1);
        reject(signal!.reason);
      };
      waiting.push(turn);
      signal?.addEventListener('abort', leave, { once: true });
    });
  }

  /** Hands the slot to the next waiting call, or frees it. */
  function release(): void {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }

  return {
    async call(call, { cwd, timeoutMs = 10_000, signal }) {
      await acquire(signal);
      const deadline = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<PfResult>(resolve => {
        timer = setTimeout(() => {
          // answered first: whatever the call makes of its abort comes after
          resolve({ kind: 'refused', detail: pfTimedOut, exit: null, timedOut: true });
          deadline.abort(new Error(pfTimedOut));
        }, timeoutMs);
      });
      try { return await Promise.race([execute(call, { cwd, timeoutMs, deadline: deadline.signal }), late]); }
      finally {
        clearTimeout(timer);
        release();
      }
    },
  };
}

/** The refusal of every call while no engine runs in this process (an embedding without one: tests, tools). */
export const engineDown: PfResult = { kind: 'refused', code: 'DAEMON-410', detail: 'the station engine is not running', exit: 1 };

/** A Pf whose every call answers `answer` (default engineDown) and touches nothing. */
export function offlinePf(answer: PfResult = engineDown): Pf {
  return createPf(async () => answer);
}

/** Aborts when the response's connection closes before the answer was sent (the client gave up or timed out). */
export function requestAborted(res: ServerResponse): AbortSignal {
  const gone = new AbortController();
  if (res.destroyed && !res.writableFinished) gone.abort();
  else res.once('close', () => { if (!res.writableFinished) gone.abort(); });
  return gone.signal;
}

function clean(text: string, secret?: string): string {
  let value = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim();
  if (secret) value = value.replaceAll(secret, '[redacted]');
  return value.length > maxDetail ? `${value.slice(0, maxDetail)}…` : value;
}

type Reason = { code?: string; detail: string; context?: string; extra?: Record<string, unknown> };

function envelope(stderr: string, secret?: string): Reason | undefined {
  const lines = stderr.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    let doc: unknown;
    try { doc = JSON.parse(lines[index].trim()); } catch { continue; }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    const { code, detail, extra } = doc as Record<string, unknown>;
    if (typeof code !== 'string' || !/^[A-Z]+-\d{3}$/.test(code)) continue;
    const before = lines.slice(0, index).join('\n');
    return {
      code, detail: clean(typeof detail === 'string' && detail ? detail : code, secret),
      ...(before.trim() ? { context: secret ? before.replaceAll(secret, '[redacted]') : before } : {}),
      ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? { extra: extra as Record<string, unknown> } : {}),
    };
  }
  const last = lines.map(line => line.trim()).filter(Boolean).at(-1);
  if (last) return { detail: clean(last.replace(/^pf: /, ''), secret) };
}

function parse(stdout: Uint8Array): { value: unknown } | undefined {
  try { return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stdout)) }; }
  catch { return; }
}

/**
 * A `pf --json` run's outcome as a PfResult: its stdout (the JSON document), its stderr (the error envelope or line, and
 * any lines before it) and its exit status. `secret` is redacted from any detail or context.
 */
export function pfOutcome(stdout: Uint8Array, stderr: string, exit: number, secret?: string): PfResult {
  const hidden = secret?.trim() || undefined;
  const parsed = parse(stdout);
  if (exit === 0) return parsed ? { kind: 'json', value: parsed.value } : { kind: 'refused', detail: 'pf 返回了无法解析的输出。', exit: 0 };
  const reason = envelope(stderr, hidden) ?? { detail: `pf 以状态 ${exit} 退出。` };
  return { kind: 'refused', ...reason, exit, ...(parsed ? { value: parsed.value } : {}) };
}
