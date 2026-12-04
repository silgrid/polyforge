// golden.ts — loads conformance/golden/cli-unit/<Test>.jsonl (polyforge#286 dev.29 CR, plan-test R2).
// The format is the Go recorder's (internal/polyforge/cli/record_test.go, file comment): one JSON object per
// line, request lines ("daemon" | "hub") before the "run" line of the same run number; run 0 tags a request
// made outside any pf run (a test driving a client directly), which no pf invocation can reproduce.
// The dev.29 CREC recording adds what a run starts from (environ, cwd, the test-built trees as a delta per
// run) and the socket each request reached; a recording without them still reads (the fields are optional).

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
  /** The unix socket the CLI sent it to (CREC; absent in older recordings). */
  socket?: string;
}

/** One entry of a recorded tree: a dir, a file (text, base64 bytes, or only its size), a symlink, a socket. */
export interface TreeEntry {
  t: 'd' | 'f' | 'l' | 's';
  /** Permission bits (dirs and files). */
  m?: number;
  /** A file's text (normalized). */
  c?: string;
  /** A file's bytes when they are not UTF-8. */
  b64?: string;
  /** The size of a file whose content the recording left out (past its size bound). */
  size?: number;
  /** A symlink's target (normalized). */
  to?: string;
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
  /** The variables the run saw, as the process had them (CREC); replaces the env inference when present. */
  environ?: Record<string, string>;
  /** The working directory the CLI saw (CREC). */
  cwd?: string;
  /** The process's own working directory, when the CLI's cwd seam answered another one (CREC). */
  cwd_os?: string;
  /** The test-built trees before the run: the whole tree on a test's first run, then what the test changed
   * since the previous run ended (CREC). */
  tree?: Record<string, TreeEntry>;
  /** Paths the test removed since the previous run ended (CREC). */
  tree_gone?: string[];
  /** What the run itself changed in the trees: entries it made or changed (CREC). */
  tree_after?: Record<string, TreeEntry>;
  /** Paths the run itself removed (CREC). */
  tree_after_gone?: string[];
  /** Normalized paths two real paths shared with different content (CREC): not reproducible. */
  tree_clash?: string[];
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
