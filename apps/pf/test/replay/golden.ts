// Loads conformance/golden/cli-unit/<Test>.jsonl: one JSON object per line, the request lines ("daemon" | "hub") before
// the "run" line of the same run number. Run 0 tags a request made outside any pf run, which no pf can reproduce.

import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

/** hub: a request to the fake AIHub, made through the Cell front. */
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

/** A dir, a file (text, base64 bytes, or only its size), a symlink or a socket. */
export interface TreeEntry {
  t: 'd' | 'f' | 'l' | 's';
  /** permission bits (dirs and files) */
  m?: number;
  /** a file's text (normalized) */
  c?: string;
  /** a file's bytes when they are not UTF-8 */
  b64?: string;
  /** the size of a file whose content was over the recording's size bound */
  size?: number;
  /** a symlink's target (normalized) */
  to?: string;
}

/** The files were read after the run. */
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
  /** the working directory the CLI saw */
  cwd: string;
  /** the process's own, when the CLI was told another one */
  cwd_os?: string;
  /** the trees before the run: whole on a test's first run, then what the test changed since the previous run ended */
  tree: Record<string, TreeEntry>;
  /** paths the test removed since the previous run ended */
  tree_gone?: string[];
  /** what the run itself made or changed */
  tree_after: Record<string, TreeEntry>;
  /** what the run itself removed */
  tree_after_gone?: string[];
}

export interface GoldenTest {
  /** the recorded test's name, which is the file's base name */
  name: string;
  file: string;
  runs: RunRec[];
  /** by run number, without run 0 */
  requests: Map<number, ReqRec[]>;
  /** the requests of run 0 */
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
