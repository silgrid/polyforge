// actions.ts — the built-in action classes and the command matcher (polyforge#286 dev.31 AUTH-CORE; auth-model §1.1,
// appendix A). A class stands for a versioned list of command globs; `cmd:<glob>` for its one glob. On Claude a glob
// becomes a Bash(<glob>) rule (Claude matches it itself); on Pi a command is cut into segments and every segment's
// words, joined by one space, are matched against each glob — `*` any run of characters, everything else literal
// (match.ts, the import-free matcher this file binds to the segmenter).
//
// The segmenter is the step guard's, and only there: packages/pf-engine/stepagentassets/extensions/guard/rules.ts
// parseCommandSegments (split at && || ; | & and newlines, `cd` steps dropped, prefix assignments and the wrappers
// command/builtin/exec/env/nice/sudo/timeout skipped, heredoc bodies skipped). It is imported by path: the guard is a
// step agent asset loaded on its own (its embedded bytes are pinned by harness/test/picompat/parity.test.ts), so it
// cannot import from here. nohup is the one wrapper the guard leaves in place (its detach rule needs to see it); it
// is dropped here before matching.

// The one value import harness takes from pf-engine (main-session ruling 12-05; harness/test/frame/
// engine-types-only.test.ts allows this file only, and only while it imports node: built-ins — a leaf, so no
// pf-engine module joins harness at run time). A relative path: pf-engine's exports reach src/ only, not its
// step agent assets. The bundlers (station, pf) resolve it like any relative import.
import { parseCommandSegments } from '../../../pf-engine/stepagentassets/extensions/guard/rules.ts';
import { matchWith, segmentsWith } from './match.ts';
import { actionClasses, canonicalActions } from './normalize.ts';
import type { Action, ActionClass, ActionHit, ExpandedAction } from './types.ts';

/** The action table's version: a change to any list below is a new version (the Pi policy and PF_STEP_ACCESS carry it). */
export const actionsVersion = 1;

/** Appendix A v1. Soft by nature: an indirect run (a script, bash -c, npx, mise exec) is not seen. */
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

/** One action with its globs. */
export function expandAction(action: Action): ExpandedAction {
  if ((actionClasses as readonly string[]).includes(action)) return { action, globs: actionGlobs[action as ActionClass] };
  return { action, globs: [action.slice(cmdPrefix.length)] };
}

/** A list of actions with their globs, in the canonical order, each once. */
export function expandActions(actions: readonly Action[]): ExpandedAction[] {
  return canonicalActions(actions).map(expandAction);
}

/** The command's segments as the matcher sees them (match.ts segmentsWith over the guard's segmenter). */
export function commandSegments(command: string): string[] {
  return segmentsWith(parseCommandSegments, command);
}

/** The actions a command hits: each action once, with the first segment and glob that hit it, in the list's order. */
export function matchCommand(command: string, actions: readonly ExpandedAction[]): ActionHit[] {
  return matchWith(parseCommandSegments, command, actions) as ActionHit[];
}
