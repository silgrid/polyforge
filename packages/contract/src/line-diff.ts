import type { AgentTextChange } from './wire/client/contract.ts';

type EditOp = 'equal' | 'remove' | 'add';

const unnumbered = (line: string) => line.replace(/^(\s*)\d+\. /, '$1#. ');
const linesOf = (text: string | undefined) => (text ? text.split('\n') : []);

function backtrack(trace: readonly Int32Array[], n: number, m: number): EditOp[] {
  const ops: EditOp[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d]!;
    const k = x - y;
    const down = k === -d || (k !== d && prev[d + k - 1]! < prev[d + k + 1]!);
    const prevK = down ? k + 1 : k - 1;
    const prevX = prev[d + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push('equal');
      x--;
      y--;
    }
    ops.push(x === prevX ? 'add' : 'remove');
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push('equal');
    x--;
    y--;
  }
  return ops.reverse();
}

function myersOps(a: readonly string[], b: readonly string[]): EditOp[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(max - d, max + d + 1));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[max + k - 1]! < v[max + k + 1]!);
      let x = down ? v[max + k + 1]! : v[max + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[max + k] = x;
      if (x >= n && y >= m) return backtrack(trace, n, m);
    }
  }
  return [];
}

export function linesBetween(before: string | undefined, after: string | undefined): AgentTextChange['lines'] {
  const oldLines = linesOf(before);
  const newLines = linesOf(after);
  const oldKeys = oldLines.map(unnumbered);
  const newKeys = newLines.map(unnumbered);
  let prefix = 0;
  while (prefix < oldKeys.length && prefix < newKeys.length && oldKeys[prefix] === newKeys[prefix]) prefix++;
  let suffix = 0;
  const oldRemain = oldKeys.length - prefix;
  const newRemain = newKeys.length - prefix;
  while (
    suffix < oldRemain &&
    suffix < newRemain &&
    oldKeys[oldKeys.length - 1 - suffix] === newKeys[newKeys.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midOld = oldKeys.slice(prefix, oldKeys.length - suffix);
  const midNew = newKeys.slice(prefix, newKeys.length - suffix);
  const result: AgentTextChange['lines'] = [];
  for (let i = 0; i < prefix; i++) result.push({ text: newLines[i]! });
  if (midOld.length === 0) {
    for (let i = prefix; i < newLines.length - suffix; i++) result.push({ change: 'add', text: newLines[i]! });
  } else if (midNew.length === 0) {
    for (let i = prefix; i < oldLines.length - suffix; i++) result.push({ change: 'remove', text: oldLines[i]! });
  } else {
    let from = prefix;
    let to = prefix;
    for (const op of myersOps(midOld, midNew)) {
      if (op === 'remove') result.push({ change: 'remove', text: oldLines[from++]! });
      else if (op === 'add') result.push({ change: 'add', text: newLines[to++]! });
      else {
        from++;
        result.push({ text: newLines[to++]! });
      }
    }
  }
  for (let i = newLines.length - suffix; i < newLines.length; i++) result.push({ text: newLines[i]! });
  return result;
}
