export const LANE_FORMAT = 1;

export type LaneOwe = { file: string } | { evidence: string } | { handoff: string }
  | `${'file' | 'evidence' | 'handoff'}:${string}`;

export type LaneStep = {
  id: string;
  run: 'session' | 'tool:sync' | 'tool:publish' | 'tool:merge';
  brief?: string;
  back?: string[];
  budget?: string;
  owes?: LaneOwe[];
  access?: { files?: string; network?: string; deny?: string[] };
  hub?: { verbs: string[]; attrs?: string[] };
};

export type LaneHeader = {
  format: typeof LANE_FORMAT;
  lane: string;
  summary: string;
  max_rework?: number;
  acceptance?: 'none' | 'required';
  exclusive?: boolean;
  branch?: string;
  fits?: { conf_paths: string };
  params?: Record<string, string>;
  steps: LaneStep[];
};

export type LaneFiles = Record<string, string>;
export type LaneVersion = { name: string; version: number };
export type LaneEntry = LaneVersion & { source: LanePin['source'] };

export interface LaneClient {
  list(): Promise<LaneEntry[]>;
  read(name: string): Promise<{ files: LaneFiles; header: LaneHeader; pin: LanePin }>;
  write(name: string, files: LaneFiles): Promise<void>;
  copy(name: string, target: string): Promise<void>;
  reset(name: string): Promise<void>;
  publish(name: string): Promise<LaneVersion>;
  install(name: string, version: number): Promise<void>;
}
export type LanePin = {
  source: 'workspace' | 'factory' | 'registry';
  name: string;
  version: number;
  hash: string;
};
