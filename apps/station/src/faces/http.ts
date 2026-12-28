import { OPS, decode, type Operation } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { HttpError, record } from '../http.ts';

import type { PageBindings } from './page.ts';

export const pageRows = OPS.filter(row => row.face !== 'socket').sort((a, b) => a.path.indexOf('{') - b.path.indexOf('{'));

export function selectPage(face: 'http' | 'preview', method: string, path: string, native: boolean, reveal = false, rows = pageRows) {
  let known = false;
  for (const operation of rows) {
    if (operation.face !== face || (operation.variant === 'reveal') !== reveal) continue;
    if (operation.variant === (native ? 'standard' : 'native')) continue;
    let params;
    try { params = decode(operation, path); }
    catch { throw new HttpError(400, 'Invalid path.'); }
    if (!params) continue;
    if (operation.method === method || (operation.method === '*' && method !== 'UPGRADE')) return { operation, params };
    known = true;
  }
  if (known && path !== '/') throw new HttpError(405, 'Method not allowed.');
}

export function pageKey(operation: Operation): `${string} /${string}` {
  return `${operation.method} ${operation.path}` as `${string} /${string}`;
}

export function mountedPages(http: PageBindings, preview: PageBindings, upgrade: (...args: never[]) => void, rows = pageRows) {
  const operations = rows.filter(row => row.method === 'UPGRADE' && upgrade);
  for (const [face, bindings] of [['http', http], ['preview', preview]] as const) {
    for (const key of Object.keys(bindings)) {
      const matches = rows.filter(row => row.face === face && pageKey(row) === key);
      if (!matches.length) throw new Error(`Undeclared ${face} binding: ${key}`);
      operations.push(...matches);
    }
  }
  return operations;
}

/** What a refusal carries besides its status and detail. */
export const errorExtra = (error: PfError) => error.extra && record(JSON.parse(error.extra.text));

export const httpErrorOf = (error: PfError) => new HttpError(error.httpStatus, error.detail, errorExtra(error));

export function pageFailure(error: unknown) {
  if (error instanceof PfError) return { status: error.httpStatus, value: { error: error.detail, ...errorExtra(error) } };
  if (error instanceof HttpError) return { status: error.status, value: { error: error.message, ...error.extra } };
  return { status: 500, value: { error: 'Workstation could not complete the request.' } };
}
