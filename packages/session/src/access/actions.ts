// A class stands for a versioned list of command globs, `cmd:<glob>` for its one glob. On Claude a glob becomes a
// Bash(<glob>) rule and Claude matches it; on Pi match.ts matches it against each segment's words joined by one space
// (`*`: any run of characters, everything else literal). Pi loads the policy apart from this package, so the shared
// matcher lives with the extension.
import { parseCommandSegments } from '../pi-extensions/policy/guard-rules.ts';
import { matchWith, segmentsWith } from '../pi-extensions/policy/match.ts';
import { actionClasses, canonicalActions } from './normalize.ts';
import type { Action, ActionClass, ActionHit, ExpandedAction } from './types.ts';

/** A change to any list below is a new version: the Pi policy and PF_STEP_ACCESS carry it. */
export const actionsVersion = 1;

/** Soft by nature: an indirect run (a script, bash -c, npx, env) is not seen. */
export const actionGlobs: Readonly<Record<ActionClass, readonly string[]>> = Object.freeze({
  push: Object.freeze(['git push', 'git push *', 'gh pr create *', 'gh pr merge *', 'gh release create *']),
  destructive: Object.freeze([
    'rm -r *', 'rm -rf *', 'rm -fr *', 'rm -R *', 'git reset --hard*', 'git clean *', 'git checkout -- *', 'git restore *',
    'git branch -D *', 'git stash drop*', 'git push --force*', 'git push -f*',
  ]),
  install: Object.freeze([
    'npm install *', 'npm i *', 'pnpm add *', 'yarn add *', 'pip install *', 'pip3 install *', 'apt install *',
    'apt-get install *', 'brew install *', 'cargo install *', 'go install *',
  ]),
});

const cmdPrefix = 'cmd:';

export function expandAction(action: Action): ExpandedAction {
  if ((actionClasses as readonly string[]).includes(action)) return { action, globs: actionGlobs[action as ActionClass] };
  return { action, globs: [action.slice(cmdPrefix.length)] };
}

export function expandActions(actions: readonly Action[]): ExpandedAction[] {
  return canonicalActions(actions).map(expandAction);
}

export function commandSegments(command: string): string[] {
  return segmentsWith(parseCommandSegments, command);
}

/** Each action once, with the first segment and glob that hit it, in the list's order. */
export function matchCommand(command: string, actions: readonly ExpandedAction[]): ActionHit[] {
  return matchWith(parseCommandSegments, command, actions) as ActionHit[];
}
