import type { Dispatch, SetStateAction } from 'react';
import type { BackgroundTask, ContextUsage, History, Lease, Message, Transport } from '@polyforge/contract';
import type { OpenDialog } from '../SessionDialog.tsx';
import type { ToolAction } from '../tool-runs.ts';

type Setter<T> = Dispatch<SetStateAction<T>>;

/** The pane's state that the connection sets. */
export type PaneView = {
  setHistory: Setter<History>;
  setLive: Setter<Message[]>;
  setReadFailure: Setter<string | undefined>;
  setLoading: Setter<boolean>;
  setPaging: Setter<boolean>;
  setStatus: Setter<Lease>;
  setLeaseKnown: Setter<boolean>;
  setError: Setter<string>;
  setReady: Setter<boolean>;
  setStreamError: Setter<string>;
  setRetrying: Setter<boolean>;
  setDialogs: Setter<OpenDialog[]>;
  setDetail: Setter<BackgroundTask | undefined>;
  setQueue: Setter<{ steeringCount: number; followUpCount: number; steering: string[]; followUp: string[] }>;
  setUsage: Setter<ContextUsage | undefined>;
  setPaused: (value: boolean) => void;
  setStopPending: Setter<boolean>;
  setStopOverdue: Setter<boolean>;
  setTurnFailed: Setter<boolean>;
  setStreaming: Setter<boolean>;
  setSpeaking: Setter<boolean>;
  setWaitingSince: Setter<number | undefined>;
  dispatchTools: Dispatch<ToolAction>;
};

/** One connection of a pane to its session. `closed`: another one took its place, or the pane went. */
export type Scope = {
  readonly transport: Transport;
  readonly address: { key: string; id: string };
  readonly view: PaneView;
  readonly closed: boolean;
};
