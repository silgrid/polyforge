// acp.ts — the bidirectional JSON-RPC 2.0 framing of an ACP agent over stdio.
//
// Every stdout line decodes to at most one request, notification or response. A request id from the protocol
// only matches a response to a local pending call; the adapter's message and turn identities stay separate.

import { attachRecords, stderrLog, type HarnessProcess, type Stdio, type StdioOptions } from './process.ts';

export type AcpId = string | number;

/** One JSON-RPC error object. */
export interface AcpError {
  code: number;
  message: string;
  data?: unknown;
}

export interface AcpRequest {
  kind: 'request';
  id: AcpId;
  method: string;
  params: unknown;
}

export interface AcpNotification {
  kind: 'notification';
  method: string;
  params: unknown;
}

export interface AcpResponse {
  kind: 'response';
  id: AcpId;
  result?: unknown;
  error?: AcpError;
}

export type AcpMessage = AcpRequest | AcpNotification | AcpResponse;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value: Record<string, unknown>, key: string) => Object.hasOwn(value, key);
const validId = (value: unknown): value is AcpId =>
  (typeof value === 'string' && value.length > 0) || (typeof value === 'number' && Number.isFinite(value));

function validError(value: unknown): value is AcpError {
  return isObject(value) && typeof value.code === 'number' && Number.isInteger(value.code) &&
    typeof value.message === 'string';
}

/** Decodes one stdout line; invalid JSON or a frame outside the three JSON-RPC shapes yields null. */
export function decodeAcp(line: string): AcpMessage | null {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!isObject(raw)) return null;
  if (own(raw, 'jsonrpc') && raw.jsonrpc !== '2.0') return null;
  const hasMethod = own(raw, 'method');
  if (hasMethod) {
    if (typeof raw.method !== 'string' || raw.method.length === 0) return null;
    if (own(raw, 'params') && raw.params !== undefined && !isObject(raw.params) && !Array.isArray(raw.params)) return null;
    const params = raw.params ?? {};
    if (own(raw, 'id')) {
      if (!validId(raw.id)) return null;
      return { kind: 'request', id: raw.id, method: raw.method, params };
    }
    return { kind: 'notification', method: raw.method, params };
  }
  if (!validId(raw.id)) return null;
  const hasResult = own(raw, 'result');
  const hasError = own(raw, 'error');
  if (hasResult === hasError) return null;
  if (hasError) {
    if (!validError(raw.error)) return null;
    return { kind: 'response', id: raw.id, error: raw.error };
  }
  return { kind: 'response', id: raw.id, result: raw.result };
}

/** A request sent by this process: its write's settlement and its response are tracked separately. */
export interface AcpCall {
  written: Promise<void>;
  response: Promise<AcpResponse>;
}

export interface AcpRequestOptions {
  /** Ends the pending call while the process runs (the response still reaches the sink). */
  signal?: AbortSignal;
  /** Rejects the pending call when no response arrives in time. */
  timeoutMs?: number;
}

/** The frames of a resident ACP process. */
export interface AcpFrames extends Stdio {
  /** Writes one request with a frame-owned id; the id only correlates the local response. */
  request(method: string, params: unknown, options?: AcpRequestOptions): AcpCall;
  /** Writes one notification (session/cancel, session/update, ...). */
  notify(method: string, params: unknown): Promise<void>;
  /** Answers an agent request. */
  respond(id: AcpId, result: unknown): Promise<void>;
  /** Refuses an agent request with a JSON-RPC error. */
  fail(id: AcpId, error: AcpError): Promise<void>;
  /** Responses still awaited by this process. */
  pendingCount(): number;
}

interface Pending {
  method: string;
  answer: (response: AcpResponse) => void;
  reject: (error: Error) => void;
  finish: (run: () => void) => void;
}

/** Attaches ACP JSON-RPC frames to proc; sink sees every valid message in stream order. */
export function attachAcp(proc: HarnessProcess, sink: (message: AcpMessage, line: string) => void, o: StdioOptions = {}): AcpFrames {
  const log = o.log ?? stderrLog;
  const pending = new Map<string, Pending>();
  let sequence = 0;

  function settle(message: AcpResponse): void {
    const waiter = pending.get(String(message.id));
    if (!waiter) return;
    waiter.finish(() => waiter.answer(message));
  }

  function endPending(error: Error): void {
    for (const waiter of [...pending.values()]) waiter.finish(() => waiter.reject(error));
  }

  const stdio = attachRecords(proc, decodeAcp, (message, line) => {
    sink(message, line);
    if (message.kind === 'response') settle(message);
  }, {
    ...o,
    log,
    onExit: info => {
      try { o.onExit?.(info); } catch (err) { log(`harness: the exit consumer failed: ${err instanceof Error ? err.message : String(err)}`); }
    },
  });
  void stdio.exited.then(() => endPending(new Error('runtime: harness exited before answering ACP request')));

  function request(method: string, params: unknown, options: AcpRequestOptions = {}): AcpCall {
    const id = `acp-${++sequence}`;
    const { promise: response, resolve, reject } = Promise.withResolvers<AcpResponse>();
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (run: () => void) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', aborted);
      pending.delete(id);
      run();
    };
    const aborted = () => finish(() => reject(new Error(`runtime: ACP request ${method} canceled`)));
    const waiter: Pending = { method, answer: resolve, reject, finish };
    pending.set(id, waiter);
    if (options.signal?.aborted) aborted();
    else options.signal?.addEventListener('abort', aborted, { once: true });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => finish(() => reject(new Error(`runtime: ACP request ${method} timed out`))), options.timeoutMs);
      timer.unref();
    }
    const frame = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    const written = stdio.writeLine(JSON.stringify(frame));
    // A caller may await only the response; the write's own rejection still rejects the response below.
    written.catch(() => {});
    void written.then(
      () => undefined,
      error => finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
    );
    return { written, response };
  }

  function frame(method: string, params: unknown): string {
    return JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  return {
    ...stdio,
    request,
    notify: (method, params) => {
      if (stdio.done()) return Promise.reject(new Error('runtime: agent stdio closed'));
      return stdio.writeLine(frame(method, params));
    },
    respond: (id, result) => stdio.writeLine(JSON.stringify({ jsonrpc: '2.0', id, result })),
    fail: (id, error) => stdio.writeLine(JSON.stringify({ jsonrpc: '2.0', id, error })),
    pendingCount: () => pending.size,
  };
}
