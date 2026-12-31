export const sessionLane = 'session';

export const workedBySession = (bundle: string | null | undefined): boolean => bundle === sessionLane;

export const workflowLabel = (bundle: string | null | undefined): string | undefined =>
  workedBySession(bundle) ? '会话直接做' : bundle || undefined;
