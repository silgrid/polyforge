/** A 32-hex id for one page-side call or run; crypto.getRandomValues is available over plain HTTP too. */
export function newAttemptId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}
