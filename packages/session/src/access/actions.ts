import { parseCommandSegments } from '../pi-extensions/policy/guard-rules.ts';
import { matchWith, segmentsWith } from '../pi-extensions/policy/match.ts';
import { actionClasses, canonicalActions } from './normalize.ts';
import type { Action, ActionClass, ActionHit, ExpandedAction } from './types.ts';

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

export function matchCommand(command: string, actions: readonly ExpandedAction[]): ActionHit[] {
  return matchWith(parseCommandSegments, command, actions) as ActionHit[];
}
