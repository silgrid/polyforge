import type { HostOpKind, HostOpPhase } from './wire.ts';

export type HostServiceStatus = { running: boolean; pid?: number; startedAt?: string };
export type HostPortStatus = { port: number; listening: boolean };
export type HostOpStatus = {
  id: string; kind: HostOpKind; phase: HostOpPhase; step: string; attempt: number;
  client: string; ownerAlive: boolean;
};
export type HostStatus = {
  v: 1;
  account: 'root' | 'account';
  installed: boolean;
  current: string | null;
  hold: boolean;
  hostOp: HostOpStatus | null;
  supervisor: { running: boolean; pid?: number; startedAt?: string; version?: string };
  services: { aihub: HostServiceStatus; station: HostServiceStatus };
  ports: { page: HostPortStatus; preview: HostPortStatus; aihub: HostPortStatus };
  logs: { supervisor: string; station: string; aihub: string };
  stationIssue?: string;
};
export type HostStartReason = 'already-running' | 'hold' | 'operation' | 'not-installed' | 'launch-failed';
export type HostStartResult = { started: true } | { started: false; reason: HostStartReason };
