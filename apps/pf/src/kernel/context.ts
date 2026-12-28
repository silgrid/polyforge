// The CLI's invocation context: the execution package's call context plus what only the CLI has, its stdio and its socket link.

import { CallContext, contextWork, type CallInit, type StationLink } from '@polyforge/execution';
import { checkVersionTicket, milestoneAfterCutoff, version } from '@polyforge/host';
import type { AihubClient } from '@polyforge/hub';
import type { WorkContext } from '@polyforge/contract/host';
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

export interface CliInit extends Omit<CallInit, 'link' | 'version' | 'work'> {
  json: boolean;
  stdout: Writer;
  stderr: Writer;
  stdin: Reader;
  link?: StationLink;
}

type StoredCliInit = CliInit & { link: StationLink; version: string; work: Pick<WorkContext<AihubClient>, 'versionCheck' | 'cutoff'> };

export class CliContext extends CallContext<StoredCliInit> {
  readonly json: boolean;
  readonly stdout: Writer;
  readonly stderr: Writer;
  readonly stdin: Reader;

  constructor(init: CliInit) {
    super({ ...init, link: init.link ?? socketLink, version, work: contextWork({ versionCheck: checkVersionTicket, cutoff: milestoneAfterCutoff }) });
    this.json = init.json;
    this.stdout = init.stdout;
    this.stderr = init.stderr;
    this.stdin = init.stdin;
  }
}
