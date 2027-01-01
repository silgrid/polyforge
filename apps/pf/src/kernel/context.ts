import { CallContext, type CallInit, type StationLink } from '@polyforge/execution';
import { version } from '@polyforge/host';
import { newProxyClient, udsTransport } from '../transport/index.ts';
import type { Writer } from './flag.ts';

export interface Reader {
  readAll(): Buffer;
  fd?: number;
}

export const socketLink: StationLink = {
  engine: (profile, r) => udsTransport({ socket: r.socket, profile, token: r.token, refusal: r.refusal, timeoutMs: r.timeoutMs }),
  hub: (profile, r) => newProxyClient(r.socket, profile, { token: r.token, refusal: r.refusal }),
};

export interface CliInit extends Omit<CallInit, 'link' | 'version'> {
  json: boolean;
  stdout: Writer;
  stderr: Writer;
  stdin: Reader;
  link?: StationLink;
}

type StoredCliInit = CliInit & { link: StationLink; version: string };

export class CliContext extends CallContext<StoredCliInit> {
  readonly json: boolean;
  readonly stdout: Writer;
  readonly stderr: Writer;
  readonly stdin: Reader;

  constructor(init: CliInit) {
    super({ ...init, notice: init.json ? undefined : line => init.stderr.write(line), link: init.link ?? socketLink, version });
    this.json = init.json;
    this.stdout = init.stdout;
    this.stderr = init.stderr;
    this.stdin = init.stdin;
  }
}
