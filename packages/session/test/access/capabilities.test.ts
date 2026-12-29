import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  capabilities, enforcement, normalize, presetIds, presets,
  type Enforcement, type Harness, type PresetId,
} from '../../src/access/index.ts';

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
    },
    antigravity: {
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
        off: { strength: 'native', reasons: ['agy-no-network-off', 'soft-not-shell'] },
      },
      confirm: { strength: 'extension', reasons: ['commands-direct-only'] },
      deny: { strength: 'extension', reasons: ['commands-direct-only'] },
    },
    codex: {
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
        off: { strength: 'native', reasons: ['soft-not-shell'] },
      },
      confirm: { strength: 'extension', reasons: ['commands-direct-only'] },
      deny: { strength: 'extension', reasons: ['commands-direct-only'] },
    },
  });
});

test('enforcement: every preset on both harnesses, with its strengths', T, () => {
  const want: Record<Harness, Record<PresetId, Enforcement>> = {
    claude: {
      'allow-all': { strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      ask: { strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      guard: { strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      look: { strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
    },
    pi: {
      'allow-all': { strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      ask: { strengths: { autonomy: 'extension', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      guard: { strengths: { autonomy: 'native', files: 'extension', network: 'native', confirm: 'extension', deny: 'native' } },
      look: { strengths: { autonomy: 'native', files: 'extension', network: 'native', confirm: 'native', deny: 'native' } },
    },
    antigravity: {
      'allow-all': { strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      ask: { strengths: { autonomy: 'extension', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      guard: { strengths: { autonomy: 'native', files: 'extension', network: 'native', confirm: 'extension', deny: 'native' } },
      look: { strengths: { autonomy: 'native', files: 'extension', network: 'native', confirm: 'native', deny: 'native' } },
    },
    codex: {
      'allow-all': { strengths: { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      ask: { strengths: { autonomy: 'extension', files: 'native', network: 'native', confirm: 'native', deny: 'native' } },
      guard: { strengths: { autonomy: 'native', files: 'extension', network: 'native', confirm: 'extension', deny: 'native' } },
      look: { strengths: { autonomy: 'native', files: 'extension', network: 'native', confirm: 'native', deny: 'native' } },
    },
  };
  for (const harness of ['claude', 'pi', 'antigravity', 'codex'] as const) {
    for (const id of presetIds) assert.deepEqual(enforcement(harness, presets[id]), want[harness][id], `${harness} ${id}`);
  }
});

test('enforcement: a custom point takes the strengths of every value it uses', T, () => {
  assert.deepEqual(enforcement('pi', normalize({ autonomy: 'edits', files: 'read-only', network: 'off', deny: ['push'] })), {
    strengths: { autonomy: 'extension', files: 'extension', network: 'native', confirm: 'native', deny: 'extension' },
  });
});
