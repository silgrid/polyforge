// golden.ts — loads conformance/golden/cli-unit/<Test>.jsonl (polyforge#286 dev.29 CR, plan-test R2).
// The format is the Go recorder's (internal/polyforge/cli/record_test.go, file comment): one JSON object per
// line, request lines ("daemon" | "hub") before the "run" line of the same run number; run 0 tags a request
// made outside any pf run (a test driving a client directly), which no pf invocation can reproduce.

import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

/** One recorded request a pf run made of the fake daemon or (through the Cell front) the fake aihub. */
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
}

/** One recorded pf run: argv, the env the test set, the config files it could read (post-run), the outcome. */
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
}

/** One top-level Go test's recording. */
export interface GoldenTest {
  /** Top-level Go test name (the file's base name). */
  name: string;
  file: string;
  runs: RunRec[];
  /** Requests by run number (run 0 excluded). */
  requests: Map<number, ReqRec[]>;
  /** Requests made outside any pf run (run 0). */
  orphans: ReqRec[];
}

/** Parses one recording file's text. */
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

/** Loads every <Test>.jsonl under dir, sorted by name. */
export function loadGoldenDir(dir: string): GoldenTest[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort()
    .map((f) => {
      const file = join(dir, f);
      return parseGolden(basename(f, '.jsonl'), file, readFileSync(file, 'utf8'));
    });
}
