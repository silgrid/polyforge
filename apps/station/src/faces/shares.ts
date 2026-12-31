import { createShares, readRegistry, type DefaultHub, type ShareKindPort } from '@polyforge/hub/host';
import type { Pf } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { LaneError } from '@polyforge/workflow/host';
import { HttpError, json, queryKeys, readJson, requestAborted, verifyRefusal, writeError } from '../http.ts';
import { httpErrorOf } from './http.ts';
import { laneErrorCode, laneErrorStatus } from './lane-requests.ts';
import type { PageBindings, PageCall, PageHandler } from './page.ts';

function readyWorkflow(workflows: ShareKindPort, settled?: Promise<unknown>): ShareKindPort {
  const wait = async <T>(run: () => T | Promise<T>) => {
    await settled;
    return await run();
  };
  return {
    take: (id, version) => wait(() => workflows.take(id, version)),
    mark: (id, version, mark) => wait(() => workflows.mark(id, version, mark)),
    install: (received, as) => wait(() => workflows.install(received, as)),
    compare: (id, content) => wait(() => workflows.compare(id, content)),
    adopt: (id, content, origin) => wait(() => workflows.adopt(id, content, origin)),
    keep: (id, hash) => wait(() => workflows.keep(id, hash)),
    origin: id => wait(() => workflows.origin(id)),
  };
}

function translateError(error: unknown, write: boolean): unknown {
  if (error instanceof LaneError) {
    return new HttpError(laneErrorStatus(error.code), error.message, {
      code: laneErrorCode(error.code),
      ...(write && { ok: false, outcome: 'refused' }),
    });
  }
  return error instanceof PfError ? httpErrorOf(error) : error;
}

export function sharesPages({ pf, cwd, builtin, agents, skills, workflows, settled }: {
  pf: Pf;
  cwd: string;
  builtin?: () => Promise<DefaultHub>;
  agents: ShareKindPort;
  skills: ShareKindPort;
  workflows: ShareKindPort;
  settled?: Promise<unknown>;
}): PageBindings {
  const shares = createShares({
    pf,
    cwd,
    builtin,
    registry: () => readRegistry(pf, cwd),
    kinds: { agent: agents, skill: skills, workflow: readyWorkflow(workflows, settled) },
  });
  const verifyOf = (call: PageCall) => () => verifyRefusal(call.verify);
  const run = (write: boolean, handle: (call: PageCall) => Promise<Record<string, unknown>>): PageHandler => async call => {
    try {
      json(call.res, 200, await handle(call));
    } catch (error) {
      const mapped = translateError(error, write);
      throw write ? writeError(mapped) : mapped;
    }
  };

  return {
    'GET /api/shares': run(false, async call => {
      queryKeys(call.url.searchParams, ['kind']);
      call.verify();
      return shares.list(call.principal, { kind: call.url.searchParams.get('kind'), verify: verifyOf(call) }, requestAborted(call.res));
    }),
    'GET /api/shares/content': run(false, async call => {
      const params = call.url.searchParams;
      queryKeys(params, ['kind', 'hub', 'user', 'item', 'as']);
      call.verify();
      return shares.content(call.principal, {
        kind: params.get('kind'),
        hub: params.get('hub'),
        user: params.get('user'),
        item: params.get('item'),
        as: params.get('as'),
        verify: verifyOf(call),
      }, requestAborted(call.res));
    }),
    'POST /api/shares': run(true, async call => {
      if (call.req.headers.origin !== call.origin.origin) throw new HttpError(403, '请求须来自本主机页面。');
      queryKeys(call.url.searchParams, []);
      const body = await readJson(call.req, 8 * 1024);
      return shares.write(call.principal, { body, verify: verifyOf(call) }, requestAborted(call.res));
    }),
  };
}
