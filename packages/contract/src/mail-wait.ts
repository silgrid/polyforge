export type MailWait = 'notice' | 'later' | 'stopped';

const waits: Readonly<Record<string, MailWait>> = {
  'claude-steer-not-ready': 'notice', 'claude-self-started': 'notice', 'pi-compacting': 'notice',
  'turn-busy': 'notice', 'turn-starting': 'notice', 'lifecycle': 'notice',
  'turn-stopping': 'later', 'turn-ended': 'later', 'session-busy': 'later',
  'session-stopped': 'stopped',
};

export const mailWait = (reason: string | undefined): MailWait | undefined => waits[reason ?? ''];

export function reasonCode(error: unknown): string | undefined {
  const { extra } = Object(error) as { extra?: { text?: string } };
  return JSON.parse(extra?.text ?? 'null')?.reason;
}
