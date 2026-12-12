// placement.ts — the placement rule of the project-taking verbs (file
// create, recall, remember; polyforge#286 dev.29 C1 and C2, one copy since
// CDEDUP; Go: internal/polyforge/cli/verbs_aihub.go unboundProjectRequired,
// checkPlacementProject, projectRequired): a bound Cell refuses a project
// it does not map, an unbound Cell leaves the judgement to AIHub.

import { UnmappedError, type Plan } from '../../../../packages/workspace/src/index.ts';
import { WrappedError } from '@polyforge/kernel';
import type { CliContext } from '../kernel/context.ts';

/** Go unboundProjectRequired: a project-taking verb without --project on an unbound Cell (nothing is sent). */
export function unboundProjectRequired(verb: string, file: string): Error {
  return new Error(`${verb}: --project is required — this Cell is unbound (no [workspace] mapping is configured in ${file}), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace with \`pf config set '[workspace."<path>"]' projects=...\``);
}

/**
 * The placement rule over one Cell's mapping (Go checkPlacementProject's
 * judgement, pure): a bound Cell refuses a project it does not map — the
 * typed UnmappedError naming that Cell's file, and the projects it does
 * map; an unbound Cell (no mapping) passes any project to AIHub. null =
 * the project may be placed.
 */
export function placementError(plan: Plan, file: string, verb: string, project: string): Error | null {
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

/** Go checkPlacementProject: binds the project (it tells a shared directory's Cells apart), then the routed Cell's placement rule. */
export async function checkPlacementProject(cli: CliContext, verb: string, project: string): Promise<void> {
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

/** Go projectRequired: the unbound wording when a human invocation routes to an unbound Cell, else the verb's own required error. */
export async function projectRequired(cli: CliContext, verb: string, required: Error): Promise<Error> {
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
