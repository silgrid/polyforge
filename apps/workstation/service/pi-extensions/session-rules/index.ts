/**
 * polyforge-session-rules: the host's session rules (./rules.ts) in every native Pi session's system prompt.
 *
 * Loaded by the Polyforge host with `pi -e <station>/pi-extensions/session-rules/index.ts` (never installed into
 * `~/.pi/agent`). Pi builds the system prompt anew from its sections before every run; the extension adds the rules
 * as the section `polyforge_session_rules` each time, so they hold from the first prompt on and again after a
 * compaction (which keeps the system prompt out of what it summarizes), a resume or a restart. No tools, no commands,
 * no handshake (../PROTOCOL.md §12).
 */

import type { PiApi } from '../common.ts';
import { SESSION_RULES, SESSION_RULES_SECTION } from './rules.ts';

/** The slice of `before_agent_start` the extension reads: the run's mutable prompt sections. */
type BeforeAgentStart = { systemPromptOptions?: { sections?: Record<string, string> } };

export default function sessionRules(pi: PiApi): void {
  pi.on('before_agent_start', event => {
    const sections = (event as BeforeAgentStart).systemPromptOptions?.sections;
    if (sections) sections[SESSION_RULES_SECTION] = SESSION_RULES;
  });
}
