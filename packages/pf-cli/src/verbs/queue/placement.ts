// placement.ts — recall's and remember's refusal without --project
// (polyforge#286 dev.29 C2; Go: internal/polyforge/cli/verbs_aihub.go
// projectRequired). The placement rule itself (checkPlacementProject,
// unboundProjectRequired) is file create's too: C1's copy in verbs/file.

import type { CliContext } from '../../kernel/context.ts';
import { unboundProjectRequired } from '../file/index.ts';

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
