// capabilities.ts — the session capability matrix and available() (polyforge#286 dev.31 AUTH-CORE; auth-model §2.1,
// §2.2, §2.5). Each harness × dimension value: how it is enforced (native / extension / isolation / unsupported) and
// the structured reasons; the host words them (no user-facing text here). A value a harness cannot carry makes the
// point unavailable there — never a silent loosening. Today every value of both harnesses can be carried; a hard
// point's run-time prerequisites (the pinned Claude Code, Landlock, the Pi model) are the host's to check.

import { validate } from './order.ts';
import type {
  Access, AccessStrengths, Availability, Capability, CapabilityMatrix, Harness, ReasonCode, Strength,
} from './types.ts';

const cell = (strength: Strength, ...reasons: ReasonCode[]): Capability => Object.freeze({ strength, reasons: Object.freeze(reasons) });

/** The session matrix (Claude: auth-model §2.1; Pi: §2.2). */
export const capabilities: CapabilityMatrix = Object.freeze({
  claude: Object.freeze({
    // --permission-mode bypassPermissions / acceptEdits / default
    autonomy: Object.freeze({ full: cell('native'), edits: cell('native'), ask: cell('native') }),
    files: Object.freeze({
      any: cell('native'),
      // permissions.blockWritesOutsideWorkingDirectories (Claude Code ≥ 2.1.314): the file tools only
      workspace: cell('native', 'soft-not-shell', 'claude-block-writes-min-version'),
      // permissions.deny Edit/Write/NotebookEdit: the tools leave the context
      'read-only': cell('native', 'soft-not-shell'),
    }),
    // permissions.deny WebFetch/WebSearch/mcp__* (OD-AM9)
    network: Object.freeze({ open: cell('native'), off: cell('native', 'soft-not-shell') }),
    // permissions.ask / deny Bash(<glob>): an explicit ask rule prompts even under bypassPermissions
    confirm: cell('native', 'commands-direct-only'),
    deny: cell('native', 'commands-direct-only'),
    // the existing restricted profile (claude-restricted.ts)
    hard: cell('isolation', 'hard-no-shell'),
  }),
  pi: Object.freeze({
    // the policy extension's tool_call gate, its confirmations through the host's dialog
    autonomy: Object.freeze({ full: cell('native'), edits: cell('extension'), ask: cell('extension') }),
    files: Object.freeze({
      any: cell('native'),
      workspace: cell('extension', 'soft-not-shell'),
      // --tools without edit/write, the extension stopping any other writing tool
      'read-only': cell('extension', 'soft-not-shell'),
    }),
    network: Object.freeze({ open: cell('native'), off: cell('native', 'pi-no-network-tools', 'soft-not-shell') }),
    confirm: cell('extension', 'commands-direct-only'),
    deny: cell('extension', 'commands-direct-only'),
    // the existing restricted Pi (pi-restricted.ts)
    hard: cell('isolation', 'hard-no-shell'),
  }),
});

/** Whether a point can be chosen on a harness, how each dimension would be enforced there, and what to say about it. */
export function available(harness: Harness, access: Access): Availability {
  const row = capabilities[harness];
  const problems = validate(access);
  const used: Capability[] = access.enforce === 'hard'
    ? [row.hard]
    : [row.autonomy[access.autonomy], row.files[access.files], row.network[access.network],
      ...(access.confirm.length > 0 ? [row.confirm] : []), ...(access.deny.length > 0 ? [row.deny] : [])];
  const strengths: AccessStrengths = access.enforce === 'hard'
    ? { autonomy: row.hard.strength, files: row.hard.strength, network: row.hard.strength, confirm: row.hard.strength, deny: row.hard.strength }
    : {
      autonomy: row.autonomy[access.autonomy].strength,
      files: row.files[access.files].strength,
      network: row.network[access.network].strength,
      // an empty list has nothing to enforce
      confirm: access.confirm.length > 0 ? row.confirm.strength : 'native',
      deny: access.deny.length > 0 ? row.deny.strength : 'native',
    };
  const unsupported = used.filter(c => c.strength === 'unsupported').flatMap(c => c.reasons);
  const reasons = [...new Set<ReasonCode>([...problems, ...unsupported])];
  const notes = reasons.length > 0 ? [] : [...new Set(used.flatMap(c => c.reasons))];
  return { available: reasons.length === 0, reasons, strengths, notes };
}
