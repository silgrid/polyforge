// carries: v0.3.0/workstation/service/permissions.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harnessUpdateBlock } from '../permissions.ts';

test('a Claude update waits for a saved restricted default or an open session with one; an archived session does not hold it', () => {
  const session = (permissionProfile?: 'confirm' | 'workspace' | 'read-only', archived?: boolean) =>
    ({ harness: 'claude' as const, permissionProfile, ...(archived ? { archived } : {}) });
  assert.equal(harnessUpdateBlock('claude', undefined, [session(), session('confirm')]), undefined);
  assert.match(harnessUpdateBlock('claude', 'workspace', []) ?? '', /saved default permission profile/);
  assert.match(harnessUpdateBlock('claude', 'confirm', [session('read-only')]) ?? '', /existing session’s saved permission profile/);
  assert.equal(harnessUpdateBlock('claude', 'confirm', [session('workspace', true), session('read-only', true)]), undefined);
  // Pi's restricted profiles take any 1.x, so nothing holds a Pi update back.
  assert.equal(harnessUpdateBlock('pi', 'read-only', [{ harness: 'pi', permissionProfile: 'workspace' }]), undefined);
});
