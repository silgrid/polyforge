import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

export interface ReqRec {
  kind: 'daemon' | 'hub';
  test: string;
  run: number;
  seq: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  status: number;
  response_headers: Record<string, string>;
  response: string;
  socket: string;
}

export interface TreeEntry {
  t: 'd' | 'f' | 'l' | 's';
  m?: number;
  c?: string;
  b64?: string;
  size?: number;
  to?: string;
}

export interface RunRec {
  kind: 'run';
  test: string;
  run: number;
  seq: number;
  argv: string[];
  stdin: string;
  env: Record<string, string>;
  files: Record<string, string>;
  exit: number;
  stdout: string;
  stderr: string;
  environ: Record<string, string>;
  cwd: string;
  cwd_os?: string;
  tree: Record<string, TreeEntry>;
  tree_gone?: string[];
  tree_after: Record<string, TreeEntry>;
  tree_after_gone?: string[];
}

export interface GoldenTest {
  name: string;
  file: string;
  runs: RunRec[];
  requests: Map<number, ReqRec[]>;
  orphans: ReqRec[];
}

export function parseGolden(name: string, file: string, text: string): GoldenTest {
  const runs: RunRec[] = [];
  const requests = new Map<number, ReqRec[]>();
  const orphans: ReqRec[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line.trim() === '') continue;
    let ev: { kind?: unknown; run?: unknown };
    try {
      ev = JSON.parse(line) as { kind?: unknown; run?: unknown };
    } catch (err) {
      throw new Error(`${file}:${i + 1}: not JSON: ${(err as Error).message}`);
    }
    if (ev.kind === 'run') {
      runs.push(ev as RunRec);
    } else if (ev.kind === 'daemon' || ev.kind === 'hub') {
      const req = ev as ReqRec;
      if (req.run === 0) {
        orphans.push(req);
      } else {
        const list = requests.get(req.run) ?? [];
        list.push(req);
        requests.set(req.run, list);
      }
    } else {
      throw new Error(`${file}:${i + 1}: unknown kind ${JSON.stringify(ev.kind)}`);
    }
  }
  runs.sort((a, b) => a.run - b.run);
  return { name, file, runs, requests, orphans };
}

export function loadGoldenDir(dir: string): GoldenTest[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort()
    .map((f) => {
      const file = join(dir, f);
      return parseGolden(basename(f, '.jsonl'), file, readFileSync(file, 'utf8'));
    });
}
