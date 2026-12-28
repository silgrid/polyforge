/**
 * What a letter does whose session could not take it: `notice` goes when the session says it can take input, `later` at
 * the next try, `stopped` found the session's process gone.
 */
export type MailWait = 'notice' | 'later' | 'stopped';

const waits: Readonly<Record<string, MailWait>> = {
  'claude-steer-not-ready': 'notice', 'claude-self-started': 'notice', 'pi-compacting': 'notice',
  'turn-busy': 'notice', 'turn-starting': 'notice', 'lifecycle': 'notice',
  'turn-stopping': 'later', 'turn-ended': 'later', 'session-busy': 'later',
  'session-stopped': 'stopped',
};

/** Undefined: it was not delivered, and its writer is told. */
export const mailWait = (reason: string | undefined): MailWait | undefined => waits[reason ?? ''];

/** The `reason` code a refusal carries in its extra. */
export function reasonCode(error: unknown): string | undefined {
  const { extra } = Object(error) as { extra?: { text: string } };
  return extra && JSON.parse(extra.text)?.reason;
}
