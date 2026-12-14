// context.ts — the CLI's own invocation context (polyforge#572 T2D): the base call context (the execution
// package's, which the station constructs with its in-process link) plus what only the CLI has — its stdio writers
// and its socket link.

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

/** The CLI's socket link: the engine face and the AIHub proxy over the station socket. */
export const socketLink: StationLink = {
  engine: (profile, r) => udsTransport({ socket: r.socket, profile, token: r.token, refusal: r.refusal, timeoutMs: r.timeoutMs }),
  hub: (profile, r) => newProxyClient(r.socket, profile, { token: r.token, refusal: r.refusal }),
};

/** What the CLI's context is built from: the base call init plus its stdio writers; no link names its socket, and
 * the subclass supplies the base's injected version and version gate itself. */
export interface CliInit extends Omit<CallInit, 'link' | 'version' | 'work'> {
  json: boolean;
  stdout: Writer;
  stderr: Writer;
  stdin: Reader;
  link?: StationLink;
}

/** The CLI init as the base context stores it: its link always resolved, its version and version gate supplied. */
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
