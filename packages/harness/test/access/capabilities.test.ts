// The session capability matrix and available() (polyforge#286 dev.31 AUTH-CORE; auth-model §2.1, §2.2, §2.5):
// structured strengths and reason codes only — the host words them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  available, capabilities, normalize, presetIds, presets,
  type Access, type Availability, type Harness, type PresetId,
} from '@polyforge/harness/access';

const T = { timeout: 10_000 };

test('the matrix: Claude enforces every soft value natively, Pi the confirmations and the write scope by extension', T, () => {
  assert.deepEqual(capabilities, {
    claude: {
      autonomy: {
        full: { strength: 'native', reasons: [] },
        edits: { strength: 'native', reasons: [] },
        ask: { strength: 'native', reasons: [] },
      },
      files: {
        any: { strength: 'native', reasons: [] },
        workspace: { strength: 'native', reasons: ['soft-not-shell', 'claude-block-writes-min-version'] },
        'read-only': { strength: 'native', reasons: ['soft-not-shell'] },
      },
      network: {
        open: { strength: 'native', reasons: [] },
        off: { strength: 'native', reasons: ['soft-not-shell'] },
      },
      confirm: { strength: 'native', reasons: ['commands-direct-only'] },
      deny: { strength: 'native', reasons: ['commands-direct-only'] },
      hard: { strength: 'isolation', reasons: ['hard-no-shell'] },
    },
    pi: {
      autonomy: {
        full: { strength: 'native', reasons: [] },
        edits: { strength: 'extension', reasons: [] },
        ask: { strength: 'extension', reasons: [] },
      },
      files: {
        any: { strength: 'native', reasons: [] },
        workspace: { strength: 'extension', reasons: ['soft-not-shell'] },
        'read-only': { strength: 'extension', reasons: ['soft-not-shell'] },
      },
      network: {
        open: { strength: 'native', reasons: [] },
        off: { strength: 'native', reasons: ['pi-no-network-tools', 'soft-not-shell'] },
      },
      confirm: { strength: 'extension', reasons: ['commands-direct-only'] },
      deny: { strength: 'extension', reasons: ['commands-direct-only'] },
      hard: { strength: 'isolation', reasons: ['hard-no-shell'] },
    },
  });
});

test('available: every preset on both harnesses, with its strengths and the caveats to show', T, () => {
  const want: Record<Harness, Record<PresetId, Availability>> = {
    claude: {
      'allow-all': { available: true, reasons: [], notes: [],
        strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      ask: { available: true, reasons: [], notes: [],
        strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      guard: { available: true, reasons: [], notes: ['soft-not-shell', 'claude-block-writes-min-version', 'commands-direct-only'],
        strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      workspace: { available: true, reasons: [], notes: ['hard-no-shell'],
        strengths: { autonomy: 'isolation', files: 'isolation', network: 'isolation', confirm: 'isolation', deny: 'isolation' } },
      'read-only': { available: true, reasons: [], notes: ['hard-no-shell'],
        strengths: { autonomy: 'isolation', files: 'isolation', network: 'isolation', confirm: 'isolation', deny: 'isolation' } },
    },
    pi: {
      'allow-all': { available: true, reasons: [], notes: [],
        strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      ask: { available: true, reasons: [], notes: [],
        strengths: { autonomy: 'extension', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      guard: { available: true, reasons: [], notes: ['soft-not-shell', 'commands-direct-only'],
        strengths: { autonomy: 'native', files: 'extension', network: 'native', confirm: 'extension', deny: 'native' } },
      workspace: { available: true, reasons: [], notes: ['hard-no-shell'],
        strengths: { autonomy: 'isolation', files: 'isolation', network: 'isolation', confirm: 'isolation', deny: 'isolation' } },
      'read-only': { available: true, reasons: [], notes: ['hard-no-shell'],
        strengths: { autonomy: 'isolation', files: 'isolation', network: 'isolation', confirm: 'isolation', deny: 'isolation' } },
    },
  };
  for (const harness of ['claude', 'pi'] as const) {
    for (const id of presetIds) assert.deepEqual(available(harness, presets[id]), want[harness][id], `${harness} ${id}`);
  }
});

test('available: a point breaking the hard premise is not choosable, and says why', T, () => {
  const cases: [Access, Availability['reasons']][] = [
    [normalize({ enforce: 'hard' }), ['hard-needs-limited-files', 'hard-needs-network-off']],
    [normalize({ enforce: 'hard', files: 'workspace' }), ['hard-needs-network-off']],
  ];
  for (const harness of ['claude', 'pi'] as const) {
    for (const [access, reasons] of cases) {
      const got = available(harness, access);
      assert.equal(got.available, false);
      assert.deepEqual(got.reasons, reasons);
    }
  }
  // a custom soft point: the notes of every value it uses, once each, in dimension order
  assert.deepEqual(available('pi', normalize({ autonomy: 'edits', files: 'read-only', network: 'off', deny: ['push'] })), {
    available: true, reasons: [], notes: ['soft-not-shell', 'pi-no-network-tools', 'commands-direct-only'],
    strengths: { autonomy: 'extension', files: 'extension', network: 'native', confirm: 'native', deny: 'extension' },
  });
});
