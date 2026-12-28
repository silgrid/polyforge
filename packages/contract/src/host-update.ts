import type { ChannelName } from './versions.ts';

export type HostUpdateCandidate = { version: string; channel: ChannelName };

export type HostUpdateProgress = {
  status: 'running' | 'committed' | 'rolled-back' | 'failed';
  reason?: string;
  op: { id: string; kind: 'upgrade'; to: string };
  download?: { received: number; total?: number };
  events: { step: string; ev: string; detail?: string; code?: string; t?: string; attempt?: number }[];
  interrupted?: true;
};
