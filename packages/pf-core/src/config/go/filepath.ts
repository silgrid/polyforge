// filepath.ts — Go 1.26's path/filepath on Unix (polyforge#286 dev.29 B2):
// Clean, Join, IsAbs, Rel, SplitList, Ext, Base, Dir, Abs, ported from
// path/filepath and internal/filepathlite; pinned by conformance/go/b2gocompat
// (test/config-go-compat.test.ts). Only '/' and '.' are significant, so the
// functions work on JS strings directly (an escaped invalid byte is never
// one of them).

/** filepath.Clean (Rob Pike's lexical rules; "" → "."). */
export function clean(path: string): string {
  if (path === '') return '.';
  const rooted = path[0] === '/';
  const n = path.length;
  const out: string[] = [];
  let w = 0; // length of the output so far, in chars
  let r = 0;
  let dotdot = 0;
  const append = (c: string): void => {
    out.length = w;
    out.push(c);
    w++;
  };
  if (rooted) {
    append('/');
    r = 1;
    dotdot = 1;
  }
  while (r < n) {
    if (path[r] === '/') {
      r++;
    } else if (path[r] === '.' && (r + 1 === n || path[r + 1] === '/')) {
      r++;
    } else if (path[r] === '.' && path[r + 1] === '.' && (r + 2 === n || path[r + 2] === '/')) {
      r += 2;
      if (w > dotdot) {
        w--;
        while (w > dotdot && out[w] !== '/') w--;
      } else if (!rooted) {
        if (w > 0) append('/');
        append('.');
        append('.');
        dotdot = w;
      }
    } else {
      if ((rooted && w !== 1) || (!rooted && w !== 0)) append('/');
      for (; r < n && path[r] !== '/'; r++) append(path[r]!);
    }
  }
  if (w === 0) return '.';
  return out.slice(0, w).join('');
}

/** filepath.Join: the non-empty elements joined by '/' and cleaned; all empty → "". */
export function join(...elems: string[]): string {
  for (let i = 0; i < elems.length; i++) {
    if (elems[i] !== '') return clean(elems.slice(i).join('/'));
  }
  return '';
}

/** filepath.IsAbs. */
export function isAbs(path: string): boolean {
  return path.startsWith('/');
}

/** filepath.Rel: targ relative to base, or null where Go returns an error. */
export function rel(basePath: string, targPath: string): string | null {
  let base = clean(basePath);
  const targ = clean(targPath);
  if (targ === base) return '.';
  if (base === '.') base = '';
  const baseSlashed = base.length > 0 && base[0] === '/';
  const targSlashed = targ.length > 0 && targ[0] === '/';
  if (baseSlashed !== targSlashed) return null;
  const bl = base.length;
  const tl = targ.length;
  let b0 = 0;
  let bi = 0;
  let t0 = 0;
  let ti = 0;
  for (;;) {
    while (bi < bl && base[bi] !== '/') bi++;
    while (ti < tl && targ[ti] !== '/') ti++;
    if (targ.slice(t0, ti) !== base.slice(b0, bi)) break;
    if (bi < bl) bi++;
    if (ti < tl) ti++;
    b0 = bi;
    t0 = ti;
  }
  if (base.slice(b0, bi) === '..') return null;
  if (b0 !== bl) {
    const seps = base.slice(b0, bl).split('/').length - 1;
    let buf = '..' + '/..'.repeat(seps);
    if (t0 !== tl) buf += '/' + targ.slice(t0);
    return clean(buf);
  }
  return targ.slice(t0);
}

/** filepath.SplitList: "" → [], else split on ':'. */
export function splitList(path: string): string[] {
  return path === '' ? [] : path.split(':');
}

/** filepath.Ext: the suffix from the final '.' of the last element, or "". */
export function ext(path: string): string {
  for (let i = path.length - 1; i >= 0 && path[i] !== '/'; i--) {
    if (path[i] === '.') return path.slice(i);
  }
  return '';
}

/** filepath.Base: the last element after trailing slashes go; "" → ".", all slashes → "/". */
export function base(path: string): string {
  if (path === '') return '.';
  while (path.length > 0 && path[path.length - 1] === '/') path = path.slice(0, -1);
  const i = path.lastIndexOf('/');
  if (i >= 0) path = path.slice(i + 1);
  return path === '' ? '/' : path;
}

/** filepath.Dir: everything before the last element, cleaned. */
export function dir(path: string): string {
  const i = path.lastIndexOf('/');
  return clean(path.slice(0, i + 1));
}

/** filepath.Abs with cwd standing for os.Getwd() (default process.cwd()). */
export function abs(path: string, cwd: string = process.cwd()): string {
  if (isAbs(path)) return clean(path);
  return join(cwd, path);
}
