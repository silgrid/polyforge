// capabilities.ts — the session capability matrix and enforcement() (auth-model §2.1, §2.2, §2.5). Each harness ×
// dimension value: how it is enforced (native / extension) and the structured caveats; the host words them (no
// user-facing text here). Every value of both harnesses can be carried.

import type { Access, AccessStrengths, AccessHarness, Capability, CapabilityMatrix, Enforcement, ReasonCode, Strength } from './types.ts';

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
  }),
  antigravity: Object.freeze({
    autonomy: Object.freeze({ full: cell('native'), edits: cell('extension'), ask: cell('extension') }),
    files: Object.freeze({
      any: cell('native'),
      workspace: cell('extension', 'soft-not-shell'),
      'read-only': cell('extension', 'soft-not-shell'),
    }),
    network: Object.freeze({
      open: cell('native'),
      off: cell('native', 'agy-no-network-off', 'soft-not-shell'),
    }),
    confirm: cell('extension', 'commands-direct-only'),
    deny: cell('extension', 'commands-direct-only'),
  }),
});

/** How each dimension of a point would be enforced on a harness. */
export function enforcement(harness: AccessHarness, access: Access): Enforcement {
  const row = capabilities[harness];
  return { strengths: {
    autonomy: row.autonomy[access.autonomy].strength,
    files: row.files[access.files].strength,
    network: row.network[access.network].strength,
    // an empty list has nothing to enforce
    confirm: access.confirm.length > 0 ? row.confirm.strength : 'native',
    deny: access.deny.length > 0 ? row.deny.strength : 'native',
  } };
}
