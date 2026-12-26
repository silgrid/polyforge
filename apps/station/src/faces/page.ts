import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Operation, Principal, Service } from '@polyforge/contract';
import { HttpError, json, requestAborted, type Data } from '../http.ts';

export interface PageCall {
  operation: Operation;
  principal: Principal;
  params: Readonly<Record<string, string>>;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  origin: URL;
  home?: URL;
  token: string;
  verify(): void;
  admitWrite(): void;
}

export type RouteHandler = (req: IncomingMessage, res: ServerResponse, url: URL,
  context: Pick<PageCall, 'token' | 'verify' | 'origin'>) => Promise<boolean>;

export function respond(run: RouteHandler): PageHandler {
  return async call => {
    if (!await run(call.req, call.res, call.url, call)) throw new HttpError(404, 'Not found.');
  };
}

export type PageHandler = (call: PageCall) => void | Promise<void>;
export type PageBindings = Record<`${string} /${string}`, PageHandler>;

/** For JSON operations; streams own their response and use PageHandler directly. */
export function page<I>(service: Service<I, Data | null>, input: (call: PageCall) => I | Promise<I>): PageHandler {
  return async call => {
    const signal = requestAborted(call.res);
    const value = await input(call);
    call.verify();
    json(call.res, 200, await service(call.principal, value, signal));
  };
}
