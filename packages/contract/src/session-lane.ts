/**
 * What stands in a work item's workflow field, and as its current step, when the main session works it by hand: no
 * workflow and no step may have this name, and the host starts nothing for such a ticket.
 */
export const sessionLane = 'session';

/** Whether the main session works this ticket: `bundle` is its workflow field. */
export const workedBySession = (bundle: string | null | undefined): boolean => bundle === sessionLane;

/** A ticket's workflow as the pages name it; undefined while it has none. */
export const workflowLabel = (bundle: string | null | undefined): string | undefined =>
  workedBySession(bundle) ? '主会话' : bundle || undefined;
