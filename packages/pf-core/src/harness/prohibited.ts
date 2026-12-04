// prohibited.ts — Go: internal/common/harness/prohibited.go (polyforge#286 dev.29 D2b): the prohibited-actions
// prompt section (owner ruling 2026-11-10) every step dispatch and every task-lane run carries. Two facts differ
// between the callers and are parameters: the one source that may require a listed action, and the directory the
// session works in.

/** Go: StepProhibitedActions — the section a step dispatch carries (only its step definition may require one). */
export function stepProhibitedActions(capsuleRoot: string): string {
  void capsuleRoot;
  throw new Error('unimplemented: stepProhibitedActions');
}

/** Go: TaskProhibitedActions — the section a task-lane run carries (only its own prompt may require one). */
export function taskProhibitedActions(workDir: string): string {
  void workDir;
  throw new Error('unimplemented: taskProhibitedActions');
}
