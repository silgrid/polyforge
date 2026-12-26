import type { ChannelName } from './versions.ts';

/** `GET /api/host/update/candidate`: the version this host can update itself to; `null` when there is none. */
export type HostUpdateCandidate = { version: string; channel: ChannelName };

/** `GET /api/host/update`: how the host's update stands, during the download and once `hostop` runs; `null` when there is none. */
export type HostUpdateProgress = {
  status: 'running' | 'committed' | 'rolled-back' | 'failed';
  /** Why it failed, in a sentence the page can show. */
  reason?: string;
  op: { id: string; kind: 'upgrade'; to: string };
  /** The package's download, before the operation's steps: the bytes so far, and the total when the server names it. */
  download?: { received: number; total?: number };
  events: { step: string; ev: string; detail?: string; code?: string; t?: string; attempt?: number }[];
  /** The operation's process is gone before its end: only a client over SSH can resume it. */
  interrupted?: true;
};
