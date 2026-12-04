// toolwindow.ts — Go: internal/polyforge/runtime/toolwindow.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the
// harness-neutral step binding of the station's supervision tool window, resolved like the supervisor's
// fillDefaults (≤ 0 = the 30m default), so every step can bound one blocking call below the tool rule.

/** Go: toolWindowEnv — { PF_TOOL_WINDOW_MS: <the filled window in ms> }. */
export function toolWindowEnv(toolWindowMs: number): Record<string, string> {
  void toolWindowMs;
  throw new Error('unimplemented: toolWindowEnv');
}
