// The placement rule of the verbs that take a project: a bound Cell refuses a project it does not map, an unbound Cell
// leaves the judgement to AIHub.

import { UnmappedError, type Plan } from '@polyforge/settings';
import { WrappedError } from '@polyforge/kernel';

export interface PlacementContext {
  /** it tells a shared directory's Cells apart */
  bindProject(project: string): void;
  routedCellMapping(): Promise<{ plan: Plan; file: string }>;
  /** "" = not in a workflow step */
  step: string;
  /** "" = not in a one-shot task */
  task: string;
}

/** On an unbound Cell nothing is sent without --project. */
export function unboundProjectRequired(verb: string, file: string): Error {
  return new Error(`${verb}: --project is required — this Cell is unbound (no [workspace] mapping is configured in ${file}), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace on the host page`);
}

/** null = the project may be placed. */
function placementError(plan: Plan, file: string, verb: string, project: string): Error | null {
  if (plan.isEmpty()) return null;
  try {
    plan.workspaceFor(project);
    return null;
  } catch (e) {
    if (!(e instanceof UnmappedError)) throw e;
    const ue = new UnmappedError(e.project, file);
    return new Error(`${verb}: ${ue.message}; mapped here: ${plan.projects().join(', ')}`, { cause: ue });
  }
}

/** Binds the project first: it tells a shared directory's Cells apart. */
export async function checkPlacementProject(cli: PlacementContext, verb: string, project: string): Promise<void> {
  cli.bindProject(project);
  let routed: { plan: Plan; file: string };
  try {
    routed = await cli.routedCellMapping();
  } catch (e) {
    throw new WrappedError(`${verb}: `, e);
  }
  const err = placementError(routed.plan, routed.file, verb, project);
  if (err !== null) throw err;
}

/** An unbound Cell gives a person the unbound wording, else the verb's own error stands. */
export async function projectRequired(cli: PlacementContext, verb: string, required: Error): Promise<Error> {
  if (cli.step === '' && cli.task === '') {
    try {
      const { plan, file } = await cli.routedCellMapping();
      if (plan.isEmpty()) return unboundProjectRequired(verb, file);
    } catch {
      // an unreadable mapping: the verb's own error
    }
  }
  return required;
}
