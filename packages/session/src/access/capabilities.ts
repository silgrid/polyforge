import type { Access, AccessStrengths, AccessHarness, Capability, CapabilityMatrix, Enforcement, ReasonCode, Strength } from './types.ts';

const cell = (strength: Strength, ...reasons: ReasonCode[]): Capability => Object.freeze({ strength, reasons: Object.freeze(reasons) });

export const capabilities: CapabilityMatrix = Object.freeze({
  claude: Object.freeze({
    autonomy: Object.freeze({ full: cell('native'), edits: cell('native'), ask: cell('native') }),
    files: Object.freeze({
      any: cell('native'),
      // Claude Code ≥ 2.1.314, for the file tools only.
      workspace: cell('native', 'soft-not-shell', 'claude-block-writes-min-version'),
      'read-only': cell('native', 'soft-not-shell'),
    }),
    network: Object.freeze({ open: cell('native'), off: cell('native', 'soft-not-shell') }),
    // An explicit ask rule prompts even under bypassPermissions.
    confirm: cell('native', 'commands-direct-only'),
    deny: cell('native', 'commands-direct-only'),
  }),
  pi: Object.freeze({
    autonomy: Object.freeze({ full: cell('native'), edits: cell('extension'), ask: cell('extension') }),
    files: Object.freeze({
      any: cell('native'),
      workspace: cell('extension', 'soft-not-shell'),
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
  codex: Object.freeze({
    autonomy: Object.freeze({ full: cell('native'), edits: cell('extension'), ask: cell('extension') }),
    files: Object.freeze({
      any: cell('native'),
      workspace: cell('extension', 'soft-not-shell'),
      'read-only': cell('extension', 'soft-not-shell'),
    }),
    network: Object.freeze({ open: cell('native'), off: cell('native', 'soft-not-shell') }),
    confirm: cell('extension', 'commands-direct-only'),
    deny: cell('extension', 'commands-direct-only'),
  }),
});

export function enforcement(harness: AccessHarness, access: Access): Enforcement {
  const row = capabilities[harness];
  return { strengths: {
    autonomy: row.autonomy[access.autonomy].strength,
    files: row.files[access.files].strength,
    network: row.network[access.network].strength,
    confirm: access.confirm.length > 0 ? row.confirm.strength : 'native',
    deny: access.deny.length > 0 ? row.deny.strength : 'native',
  } };
}
