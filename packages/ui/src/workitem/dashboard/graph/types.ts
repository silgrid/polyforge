import type { LinkLetter, LinkNode, LinkStart } from '@polyforge/contract';

export type Column = 0 | 1 | 2;

export type GraphStart = LinkStart & { count?: number };
export type GraphLetter = LinkLetter & { count?: number };
export type GraphData = {
  nodes: LinkNode[];
  starts: GraphStart[];
  letters: GraphLetter[];
};

export type GraphOptions = {
  width?: number;
  showAll?: boolean;
  compact?: boolean;
  scale?: number;
};

export type LayoutNode = {
  id: string;
  kind: LinkNode['kind'];
  name: string;
  label: string;
  column: Column;
  x: number;
  y: number;
  w: number;
  h: number;
  count: number;
  live: number;
  grouped?: number;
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
  starts: GraphStart[];
  letters: GraphLetter[];
};

export type GraphLayout = {
  width: number;
  height: number;
  small: boolean;
  nodes: LayoutNode[];
  edges: LayoutEdge[];
};

export type GraphPick =
  | { kind: 'node'; node: LayoutNode }
  | { kind: 'edge'; edge: LayoutEdge }
  | null;
