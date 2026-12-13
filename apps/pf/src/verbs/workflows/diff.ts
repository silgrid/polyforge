// diff.ts — the file diff a workflow publish and install show (polyforge#286 dev.31 REG-CLI; the workflow
// registry's review: "the whole diff against the previous version"). A line diff (Myers) rendered as unified hunks
// with three lines of context, changes separated by at most six unchanged lines in one hunk; past maxEdits the whole
// file is replaced. Its shape is the host page's FileDiff (apps/desktop/src/renderer/workflow-client.ts).
//
// One implementation: the host service's own copy (apps/station/src/workflows.ts diffFiles) goes when the
// workflow page moves its publish onto this library (REG-UI).

const byName = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** One file's change: added, removed or modified, its unified hunks and line counts. */
export interface FileDiff {
  path: string;
  status: 'added' | 'removed' | 'modified';
  patch: string;
  added: number;
  removed: number;
}

const maxEdits = 4000;

function lines(text: string | null): string[] {
  return text === null || text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

function editScript(a: string[], b: string[]): ('=' | '-' | '+')[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max + 1;
  const trace: Int32Array<ArrayBuffer>[] = [];
  let v: Int32Array<ArrayBuffer> = new Int32Array(2 * max + 3);
  let found = -1;
  for (let d = 0; d <= Math.min(max, maxEdits); d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return [...Array<'-'>(n).fill('-'), ...Array<'+'>(m).fill('+')];
  const ops: ('=' | '-' | '+')[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    v = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = v[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push('=');
      x--;
      y--;
    }
    ops.push(x === prevX ? '+' : '-');
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push('=');
    x--;
    y--;
  }
  return ops.reverse();
}

/** unifiedPatch: before → after as unified hunks (null: the file is absent on that side). */
export function unifiedPatch(before: string | null, after: string | null): { patch: string; added: number; removed: number } {
  const a = lines(before);
  const b = lines(after);
  // within each run of changes, removals go before additions
  const raw = editScript(a, b);
  const ops: ('=' | '-' | '+')[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw[i] === '=') {
      ops.push('=');
      i++;
      continue;
    }
    let end = i;
    while (end < raw.length && raw[end] !== '=') end++;
    const run = raw.slice(i, end);
    ops.push(...run.filter((op) => op === '-'), ...run.filter((op) => op === '+'));
    i = end;
  }
  const rows: { op: '=' | '-' | '+'; ai: number; bi: number }[] = [];
  let ai = 0;
  let bi = 0;
  for (const op of ops) {
    rows.push({ op, ai, bi });
    if (op !== '+') ai++;
    if (op !== '-') bi++;
  }
  const hunks: string[] = [];
  let added = 0;
  let removed = 0;
  for (let i = 0; i < rows.length; ) {
    if (rows[i]!.op === '=') {
      i++;
      continue;
    }
    const start = Math.max(0, i - 3);
    let end = i;
    // extend over changes separated by at most six unchanged lines
    for (;;) {
      while (end < rows.length && rows[end]!.op !== '=') end++;
      let next = end;
      while (next < rows.length && rows[next]!.op === '=') next++;
      if (next < rows.length && next - end <= 6) {
        end = next;
        continue;
      }
      end = Math.min(rows.length, end + 3);
      break;
    }
    const slice = rows.slice(start, end);
    const aStart = slice[0]!.ai;
    const bStart = slice[0]!.bi;
    const aLen = slice.filter((r) => r.op !== '+').length;
    const bLen = slice.filter((r) => r.op !== '-').length;
    const body = slice.map((r) => {
      if (r.op === '-') {
        removed++;
        return `-${a[r.ai]}`;
      }
      if (r.op === '+') {
        added++;
        return `+${b[r.bi]}`;
      }
      return ` ${a[r.ai]}`;
    });
    hunks.push([`@@ -${aLen ? aStart + 1 : aStart},${aLen} +${bLen ? bStart + 1 : bStart},${bLen} @@`, ...body].join('\n'));
    i = end;
  }
  return { patch: hunks.join('\n'), added, removed };
}

/** diffFiles: every path that differs between before and after (path → text), in Go string order. */
export function diffFiles(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): FileDiff[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort(byName);
  const out: FileDiff[] = [];
  for (const path of paths) {
    const a = before.get(path) ?? null;
    const b = after.get(path) ?? null;
    if (a === b) continue;
    out.push({ path, status: a === null ? 'added' : b === null ? 'removed' : 'modified', ...unifiedPatch(a, b) });
  }
  return out;
}
