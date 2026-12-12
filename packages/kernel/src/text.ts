/** strings.TrimRight(s, cutset) for an ASCII cutset. */
export function trimRightASCII(s: string, cutset: string): string {
  let end = s.length;
  while (end > 0 && cutset.includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}
