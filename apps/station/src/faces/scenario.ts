import { createScenario, type ScenarioPorts } from '@polyforge/execution';
import { failure } from '@polyforge/kernel';
import { pollEvents } from '../events.ts';
import { json, readJson, requestAborted, type Data } from '../http.ts';
import { pageKey } from './http.ts';
import type { PageBindings } from './page.ts';

export type { ScenarioPorts };

export function scenario<Input extends object = Data>(ports: ScenarioPorts<Input>) {
  const { operations, mounted, call } = createScenario(ports, pollEvents);
  const pages: PageBindings = {};
  for (const { operation, handler } of mounted.values()) {
    if (operation.face !== 'http') continue;
    pages[pageKey(operation)] = async ({ req, res, principal, url, verify, origin, params }) => {
      const signal = requestAborted(res);
      const read = operation.method === 'GET' || operation.method === 'HEAD';
      const emptyDelete = operation.method === 'DELETE' && req.headers['content-type'] === undefined
        && !Number(req.headers['content-length'] ?? 0);
      const body = read || emptyDelete ? {} : await readJson(req);
      verify();
      if (!read && req.headers.origin !== origin.origin) {
        throw failure(403, '需要主机页面发起的请求（Origin）。', { ok: false, outcome: 'refused' });
      }
      const result = await handler(principal, body, url.searchParams, signal, params);
      json(res, 200, (result ?? { ok: true }) as Data);
    };
  }
  return { operations, pages, call };
}
