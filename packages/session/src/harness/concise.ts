// concise.ts — Go: internal/common/harness/concise.go (polyforge#286 dev.29 D2b): the one short output-discipline
// rule (polyforge#101) every agent surface carries — each step dispatch (under the prohibited actions) and every
// task-lane input — rendered from this one source, byte for byte. ConciseGuidanceBlock / HasConciseGuidance and
// their markers are not ported (TS-SPLIT §9.1 E-6: only the deferred doctor check Y3 used them).

/** Go: conciseRuleText — the rule's own text, the one source. */
const conciseRuleText =
  '## Output discipline (concise, plain speech)\n\n' +
  '- Lead with the outcome: the first line of a reply states the result or the next action — no preamble, no process retelling, no sign-off.\n' +
  "- Match the reply's length and depth to the question; explain a term where it first appears; no filler, no decorative structure.\n" +
  "- A task's own required format (a JSON contract, a fixed schema) always wins over this rule's shape.\n" +
  "- Keep raw material out of the conversation: full command output, logs and dumps go into a dedicated subdirectory of the workspace's temporary directory; the reply carries counts, differences, short excerpts and the paths to read on.\n" +
  '- Once a report is filed where it belongs, later replies carry conclusions and references only.\n';

/** Go: ConciseRule — the rule, its `## ` heading included, ending in a newline. */
export function conciseRule(): string {
  return conciseRuleText;
}
