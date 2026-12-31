import type { Harness } from '@polyforge/contract';

export type Node = {
  id: string;
  kind: 'person' | 'timer' | 'session' | 'agent';
  name: string;
  harness?: Harness;
};

export type Start = {
  from: string;
  to: string;
  session: string;
  at: number;
  project?: string;
  live?: true;
};

export type Letter = {
  from: string;
  to: string;
  at: number;
  session: string;
  project?: string;
  wi?: string;
};

export type LinksReply = {
  nodes: Node[];
  starts: Start[];
  letters: Letter[];
};

export type Column = 0 | 1 | 2;

export type GraphOptions = {
  width?: number;
  showAll?: boolean;
  compact?: boolean;
};

export type LayoutNode = {
  id: string;
  kind: Node['kind'];
  name: string;
  label: string;
  harness?: Harness;
  column: Column;
  x: number;
  y: number;
  w: number;
  h: number;
  count: number;
  live: number;
  grouped?: number;
  members?: string[];
};

export type LayoutEdge = {
  id: string;
  kind: 'start' | 'letter';
  from: string;
  to: string;
  count: number;
  live: number;
  thick: number;
  faint: boolean;
  path: string;
  starts: Start[];
  letters: Letter[];
};

export type GraphTableRow = {
  id: string;
  kind: 'start' | 'letter';
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  count: number;
  live: number;
};

export type GraphLayout = {
  width: number;
  height: number;
  small: boolean;
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  totalEdges: number;
  faintCount: number;
  faintableCount: number;
  table: GraphTableRow[];
};

export type GraphPick =
  | { kind: 'node'; node: LayoutNode }
  | { kind: 'edge'; edge: LayoutEdge }
  | null;
