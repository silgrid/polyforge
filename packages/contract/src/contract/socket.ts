import type { Operation } from '../op.ts';
import { PfError, asPfError, errorText } from '@polyforge/kernel';
import { ERROR_CODES } from './gen/errors.ts';
import { envelopeLine } from './envelope.ts';

export type TokenKind = 'step' | 'task' | 'butler';

export interface Claims {
  cell: string;
  project?: string;
  session?: string;
  wi: string;
  step: string;
  round: number;
  spawnN: number;
  kind: TokenKind;
}

export interface EngineRequest {
  method: string;
  path: string;
  headers?: Readonly<Record<string, string>>;
  body?: Uint8Array | null;
  signal?: AbortSignal;
}

export interface EngineResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  hold?: boolean;
}

export interface EngineTransport {
  request(req: EngineRequest): Promise<EngineResponse>;
}

export type Scope = 'host' | 'cell';

export interface UserIdentity {
  readonly kind: 'user';
  readonly profile: string;
}

export interface AgentIdentity {
  readonly kind: TokenKind;
  readonly claims: Readonly<Claims>;
}

export type Identity = UserIdentity | AgentIdentity;

export const DEFAULT_PROFILE = 'default';

export interface Hub {
  readonly profile: string;
}

export interface HubResolver {
  resolve(profile: string): Hub;
}

export interface RouteRequest {
  readonly method: string;
  readonly path: string;
  readonly rawQuery: string;
  readonly params: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly identity: Identity;
  readonly hub: Hub | null;
  readonly signal: AbortSignal;
}

export type RouteHandler = (req: RouteRequest) => Promise<EngineResponse>;

export interface RoutePattern {
  readonly scope: Scope;
  readonly method: string;
  readonly path: string;
}

export interface Route<D> extends RoutePattern {
  readonly handler: (deps: D) => RouteHandler;
}

export function bindSocket<D>(operation: Operation, scope: Scope, handler: Route<D>['handler']): Route<D> {
  return { scope, method: operation.method === '*' ? '' : operation.method, path: operation.path, handler };
}

export interface SocketRegistrar {
  registerRoute(method: string, path: string, scope: Scope, handler: RouteHandler): void;
}

export function answerJSON(status: number, json: string): EngineResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(json + '\n') };
}

export function answerError(code: string, detail: string): EngineResponse {
  return envelope(new PfError(code, detail));
}

export function answerErrorOf(err: unknown): EngineResponse {
  const pe = asPfError(err);
  if (pe !== null) return envelope(pe);
  return answerError(ERROR_CODES.ErrDaemonInternal, errorText(err));
}

function envelope(e: PfError): EngineResponse {
  return { status: e.httpStatus, headers: { 'content-type': 'application/json' }, body: Buffer.from(envelopeLine(e.toAPIError())) };
}
