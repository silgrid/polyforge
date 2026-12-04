// placement.ts — the project rules of the project-taking verbs (polyforge#286
// dev.29 C2; Go: internal/polyforge/cli/verbs_aihub.go unboundProjectRequired,
// projectRequired, checkPlacementProject). The routed Cell's [workspace]
// mapping decides: a bound Cell places only the projects it maps (a loud
// local refusal otherwise, nothing sent); an unbound Cell places any named
// project and AIHub decides. file create (C1) applies the same rules; each
// lane carries its copy until one shared home is chosen.

import { UnmappedError } from '@polyforge/pf-core/config';
import { WrappedError } from '@polyforge/pf-core/errors';
import type { CliContext } from '../../kernel/context.ts';

/** unboundProjectRequired: a project-taking verb without --project on an unbound Cell (file = its mapping file). */
export function unboundProjectRequired(verb: string, file: string): Error {
  return new Error(`${verb}: --project is required — this Cell is unbound (no [workspace] mapping is configured in ${file}), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace with \`pf config set '[workspace."<path>"]' projects=...\``);
}

/** projectRequired: the unbound wording when a human invocation routes to an unbound Cell, else the verb's own required error. */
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

/**
 * checkPlacementProject: binds project (it names the Cell in a shared
 * directory), then validates it against the routed Cell's mapping — a bound
 * Cell that does not map it is a local error naming the projects it does
 * map; an unbound Cell passes every project.
 */
export async function checkPlacementProject(cli: CliContext, verb: string, project: string): Promise<void> {
  cli.bindProject(project);
  let routed;
  try {
    routed = await cli.routedCellMapping();
  } catch (e) {
    throw new WrappedError(`${verb}: `, e);
  }
  const { plan, file } = routed;
  if (plan.isEmpty()) return;
  try {
    plan.workspaceFor(project);
  } catch (e) {
    const err = e instanceof UnmappedError ? new UnmappedError(e.project, file) : e;
    throw new Error(`${verb}: ${(err as Error).message}; mapped here: ${plan.projects().join(', ')}`, { cause: err });
  }
}
