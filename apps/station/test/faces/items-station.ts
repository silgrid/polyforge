// The station the work-item route tests run against (test/station-fake.ts): the AIHub's work items (the summary list,
// one work item, a create) and the engine rows of one Cell (ops status, tasks, watch, transcript, override,
// analysis). Each answer comes from `replies`, most specific first — `<profile>/<key>/<target>`, `<profile>/<key>`,
// `<key>/<target>`, `<key>` — else from `baseline`; a reply is `{json}`, `{refuse: [code, detail, extra?]}` (a typed
// refusal), `{status, text}` (a body that is no JSON), `{delay}` before it, `{never: true}` (no answer) and, for the
// queue, `pageless` (an AIHub that predates paging). The queue pages its `json.items` the way AIHub does: only the
// asked status, created_at DESC, past `after`, at most `limit`, the summary row, next_cursor naming the last row.
//
// The log names each request by the pf verb whose op makes it, with that verb's values in their order — e.g. the
// summary list read `['queue', '--project', p, '--summary', '--status', s, '--limit', n, '--after', c]` — so a test
// states which reads and writes a page made; `stdins` holds a file create's body.
import { setTimeout as delay } from 'node:timers/promises';
import { fakeStation, ok, refuse } from '../station-fake.ts';
import type { FakeCell, FakeReply, FakeRequest, FakeStation } from '../station-fake.ts';

export type WorkReply = { json?: unknown; refuse?: [string, string, unknown?]; status?: number; text?: string; delay?: number; never?: boolean;
  pageless?: boolean };
/** One request as it started (`prefix` names its Cell, `pid` the request) or as it ended (`end`: the pid). */
export type WorkLine = { prefix: [string, string, string]; argv: string[]; pid: number } | { end: number };

const place = (item: any) => `wil1|${item.created_at}|${item.id}`;
const precedes = (a: string[], b: string[]) => a[0] !== b[0] ? a[0]! > b[0]! : a[1]! > b[1]!;

export function workItemsStation(root: string, cells: Record<string, FakeCell>, baseline: Record<string, unknown>) {
  const s = fakeStation({ root, cells });
  let replies: Record<string, WorkReply> = {};
  const log: WorkLine[] = [];
  let pids = 0;
  const stdins: string[] = [];

  async function answer(req: FakeRequest, key: string, target: string, argv: string[], shape?: (json: any, reply: WorkReply) => unknown): Promise<FakeReply> {
    const pid = ++pids;
    log.push({ prefix: ['--profile', req.profile, '--json'], argv, pid });
    const reply = replies[`${req.profile}/${key}/${target}`] ?? replies[`${req.profile}/${key}`] ?? replies[`${key}/${target}`] ?? replies[key]
      ?? { json: baseline[key] };
    try {
      if (reply.delay) await delay(reply.delay);
      if (reply.never) return await new Promise<never>(() => {});
      if (reply.refuse) return refuse(reply.refuse[0], reply.refuse[1], reply.refuse[2]);
      if (reply.text !== undefined) return { status: reply.status ?? 200, text: reply.text };
      return ok(shape ? shape(reply.json, reply) : reply.json, reply.status ?? 200);
    } finally { log.push({ end: pid }); }
  }

  s.hub('GET', '/api/v1/work-items/{ref}', req => {
    const ref = decodeURIComponent(req.path.slice('/api/v1/work-items/'.length));
    return answer(req, 'file show', ref, ['file', 'show', ref]);
  });
  s.hub('GET', '/api/v1/work-items/{wi}/dependencies', () => ok(replies.dependencies?.json ?? { blocking: [], blocked_by: [] }));
  s.hub('GET', '/api/v1/notes', req => answer(req, 'notes', '', ['notes']));
  s.hub('GET', '/api/v1/work-items/{ref}/notes', req => {
    const ref = decodeURIComponent(req.path.split('/')[4]!);
    return answer(req, 'file note list', ref, ['file', 'note', 'list', ref]);
  });
  /** One queue page: `pf queue` summary rows, or the full list (the brief search) with content and attrs. */
  function queueAnswer(req: FakeRequest, summary: boolean) {
    const q = req.query;
    const project = q.get('project') ?? '';
    const [status, limit, after] = [q.get('status') ?? '', q.get('limit') ?? '', q.get('after') ?? ''];
    const argv = ['queue', '--project', project, ...(summary ? ['--summary'] : []), ...(status ? ['--status', status] : []),
      ...(limit ? ['--limit', limit] : []), ...(after ? ['--after', after] : [])];
    return answer(req, 'queue', project, argv, (json, reply) => {
      if (!Array.isArray(json?.items)) return json;
      const listed = json.items.filter((item: any) => !status || item.status === status);
      const from = after ? Buffer.from(after, 'base64url').toString('utf8').split('|').slice(1) : undefined;
      const rest = from ? listed.filter((item: any) => precedes(from, [item.created_at, item.id])) : listed;
      const items = rest.slice(0, limit ? Number(limit) : undefined).map((item: any) => {
        if (!summary) return item;
        const { content: _c, attrs: _a, labels: _l, comments: _m, ...kept } = item;
        return kept;
      });
      const next = rest.length > items.length ? Buffer.from(place(items.at(-1))).toString('base64url') : '';
      return { ...json, items, total: items.length, ...(reply.pageless ? {} : { next_cursor: next }) };
    });
  }
  // registered after the item row: the summary path matches its pattern too, and the latest registration wins
  s.hub('GET', '/api/v1/work-items/summary', req => queueAnswer(req, true));
  s.hub('GET', '/api/v1/work-items', req => req.query.has('milestone') || req.query.has('attr')
    ? answer(req, 'list', req.query.get('milestone') ?? req.query.get('attr') ?? '', ['list'])
    : queueAnswer(req, false));
  s.hub('POST', '/api/v1/work-items', req => {
    const body = req.json();
    stdins.push(body.content);
    return answer(req, 'file create', '', ['file', 'create', `--project=${body.project}`, `--goal=${body.goal}`,
      ...(body.bundle_name ? [`--bundle=${body.bundle_name}`] : []), '--content=-']);
  });
  s.route('GET', '/status', req => answer(req, 'ops status', '', ['ops', 'status']), 'cell');
  s.route('GET', '/task/list', req => answer(req, 'task list', '', ['task', 'list']));
  s.route('GET', '/task/show/{id}', req => answer(req, 'task show', req.params.id!, ['task', 'show', req.params.id!]));
  s.route('GET', '/jobs/{wi}/watch', req => answer(req, 'watch', req.params.wi!, ['watch', req.params.wi!, '--once']));
  s.route('GET', '/jobs/{wi}/transcript', req => {
    const q = req.query;
    const flags = (['step', 'round', 'spawn', 'after', 'limit'] as const).flatMap(name => {
      const value = q.get(name);
      return value === null ? [] : [`--${name}`, value];
    });
    return answer(req, 'transcript', req.params.wi!, ['watch', req.params.wi!, '--transcript', ...flags]);
  });
  s.route('GET', '/jobs/{wi}/overrides', req => answer(req, 'override', req.params.wi!, ['override', req.params.wi!]));
  s.route('POST', '/jobs/{wi}/overrides', req => {
    const body = req.json();
    const flag = body.skip === true ? '--skip' : body.skip === false ? '--unskip' : body.clear_models ? '--clear-models' : `--models=${(body.models ?? []).join(',')}`;
    return answer(req, 'override write', req.params.wi!, ['override', req.params.wi!, `--step=${body.step}`, flag]);
  });
  s.route('POST', '/jobs/{wi}/claim', req => answer(req, 'claim', req.params.wi!, ['submit', req.params.wi!]));
  // a confirm's one PATCH of the work item (ready, a version ticket's release lane bound)
  s.hub('PATCH', '/api/v1/work-items/{wi}', req => answer(req, 'door', '', ['resume', req.path.split('/')[4]!]));

  s.hub('POST', '/api/v1/work-items/{wi}/wrap', req => answer(req, 'wrap', '', ['wrap', req.path.split('/')[4]!]));

  return Object.assign(s as FakeStation, {
    replies: async (next: Record<string, WorkReply> = {}) => { replies = next; },
    log, stdins,
  });
}
