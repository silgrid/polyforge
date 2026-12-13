export function paramValueProblem(value: string): string {
  if (/[\r\n]/.test(value)) return 'a param value is one line (no newline)';
  return Buffer.byteLength(value) > 256 ? 'a param value is at most 256 bytes' : '';
}
