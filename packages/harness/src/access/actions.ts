// actions.ts — the built-in action classes and the command matcher (polyforge#286 dev.31 AUTH-CORE; auth-model §1.1,
// appendix A). A class stands for a versioned list of command globs; `cmd:<glob>` for its one glob. On Claude a glob
// becomes a Bash(<glob>) rule (Claude matches it itself); on Pi a command is cut into segments and every segment's
// words, joined by one space, are matched against each glob — `*` any run of characters, everything else literal.
//
// The segmenter is the step guard's, and only there: packages/pf-engine/stepagentassets/extensions/guard/rules.ts
// parseCommandSegments (split at && || ; | & and newlines, `cd` steps dropped, prefix assignments and the wrappers
// command/builtin/exec/env/nice/sudo/timeout skipped, heredoc bodies skipped). It is imported by path: the guard is a
// step agent asset loaded on its own (its embedded bytes are pinned by harness/test/picompat/parity.test.ts), so it
// cannot import from here, and pf-engine's exports do not reach its assets. rules.ts imports node:path only — no
// pf-engine module joins harness at run time. nohup is the one wrapper the guard leaves in place (its detach rule
// needs to see it); it is dropped here before matching.

import { parseCommandSegments } from '../../../pf-engine/stepagentassets/extensions/guard/rules.ts';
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

/** Whether a glob matches the whole text: `*` any run of characters (none included), every other character literal. */
export function globMatches(glob: string, text: string): boolean {
  const body = glob.split('*').map(part => part.replace(/[\\^$.|?+()[\]{}]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}$`, 's').test(text);
}

// A word as the guard's lexer reads it back as one word: bare when it holds only plain characters, else quoted.
function requote(word: string): string {
  if (/^[A-Za-z0-9_./=:@%+,~^-]+$/.test(word)) return word;
  if (!word.includes("'")) return `'${word}'`;
  return `"${word.replace(/[\\"$`]/g, '\\$&')}"`;
}

/**
 * The command's segments as the matcher sees them: each segment's words joined by one space. A leading nohup is
 * dropped and the rest read again by the same segmenter (so `nohup timeout 5 git push` is `git push`).
 */
export function commandSegments(command: string): string[] {
  const out: string[] = [];
  for (const { argv } of parseCommandSegments(command, '/')) {
    let words = argv;
    if (words[0] === 'nohup') {
      while (words[0] === 'nohup') words = words.slice(1);
      out.push(...commandSegments(words.map(requote).join(' ')));
      continue;
    }
    if (words.length > 0) out.push(words.join(' '));
  }
  return out;
}

/** The actions a command hits: each action once, with the first segment and glob that hit it, in the list's order. */
export function matchCommand(command: string, actions: readonly ExpandedAction[]): ActionHit[] {
  const segments = commandSegments(command);
  const hits: ActionHit[] = [];
  for (const { action, globs } of actions) {
    hit: for (const segment of segments) {
      for (const glob of globs) {
        if (globMatches(glob, segment)) {
          hits.push({ action, segment, glob });
          break hit;
        }
      }
    }
  }
  return hits;
}
