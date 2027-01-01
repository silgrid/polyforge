import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { automationAuthoringId, automationDraftDir } from '@polyforge/contract';
import {
  agentDraftRoot,
  allowlistedEnv,
  born,
  checkedSlug,
  checkedText,
  cleanupByMarkers,
  createDraftChats,
  createVersions,
  daemonEnvAllowed,
  daemonEnvNames,
  daemonEnvPrefixes,
  draftNamed,
  editsDraft,
  envNameRe,
  eventSendRefusal,
  harnessDir,
  joinPath,
  killGroup,
  latestDue,
  liaisonAgent,
  linesBetween,
  namesIn,
  nextTimerAt,
  ownerEnv,
  parseObject,
  scanEnvMarkers,
  textIn,
  timerIntervals,
  unreadable,
  validZone,
  zonedTime,
  type Session,
} from '../index.ts';
import { stepEnv } from '../src/runtime/proc/stepenv.ts';

test('session exports all helpers required by automation and listener units', () => {
  for (const fn of [
    allowlistedEnv, born, checkedSlug, checkedText, cleanupByMarkers, createDraftChats,
    createVersions, daemonEnvAllowed, draftNamed, editsDraft, eventSendRefusal, harnessDir,
    joinPath, killGroup, latestDue, linesBetween, namesIn, nextTimerAt, ownerEnv, parseObject,
    scanEnvMarkers, textIn, unreadable, validZone, zonedTime,
  ]) {
    assert.equal(typeof fn, 'function');
  }
  assert.ok(daemonEnvNames.includes('PATH'));
  assert.ok(daemonEnvPrefixes.includes('LC_'));
  assert.ok(envNameRe.test('PATH'));
  assert.ok(timerIntervals.includes(1));
});

test('editsDraft and agentDraftRoot recognize automation editing sessions and draft directories', () => {
  const state = '/tmp/pf-state';
  const session = { agent: { id: automationAuthoringId, name: '编辑自动化', prompt: '' } } as Session;
  assert.equal(editsDraft(session), true);
  assert.equal(
    agentDraftRoot(state, join(state, automationDraftDir, 'auto-1', 'sub')),
    join(state, automationDraftDir, 'auto-1'),
  );
  assert.equal(agentDraftRoot(state, state), undefined);
});

test('eventSendRefusal blocks butler, step, started child, and liaison sessions, allowing ordinary and editing sessions', () => {
  assert.ok(eventSendRefusal({ kind: 'butler' } as Session));
  assert.ok(eventSendRefusal({ butler: { cell: 'default', project: 'p', generation: 1, wi: 'wi_1' } } as Session));
  assert.ok(eventSendRefusal({ dispatch: 'step' } as Session));
  assert.ok(eventSendRefusal({ startedBy: 'parent-session' } as Session));
  assert.ok(eventSendRefusal({ agent: { id: liaisonAgent, name: '联络员', prompt: '' } } as Session));
  assert.equal(eventSendRefusal({} as Session), undefined);
  assert.equal(
    eventSendRefusal({ agent: { id: automationAuthoringId, name: '编辑自动化', prompt: '' } } as Session),
    undefined,
  );
});

test('allowlistedEnv filters base env, strips secrets and PF_ vars, and merges custom additions while stepEnv stays closed', () => {
  const env = allowlistedEnv({
    base: {
      PATH: '/usr/bin',
      HOME: '/home/u',
      PF_STATION_PASSWORD: 'secret-pw',
      SECRET_TOKEN: 'leaked',
      TMPDIR: 'top-secret',
    },
    additions: {
      PF_AUTOMATION_RUN: 'run-123',
      PF_DAEMON_SOCKET: '/tmp/d.sock',
    },
    secrets: ['top-secret'],
  });
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    HOME: '/home/u',
    PF_AUTOMATION_RUN: 'run-123',
    PF_DAEMON_SOCKET: '/tmp/d.sock',
  });
  assert.throws(
    () => stepEnv({ base: {}, additions: { PF_AUTOMATION_RUN: 'run-123' }, secrets: [] }),
    /not a step environment name/,
  );
});

test('zonedTime computes exact epoch milliseconds in a time zone', () => {
  assert.equal(zonedTime(2027, 1, 1, 9, 30, 'UTC'), Date.UTC(2027, 0, 1, 9, 30));
  assert.equal(zonedTime(2027, 1, 1, 9, 30, 'Asia/Shanghai'), Date.UTC(2027, 0, 1, 1, 30));
});
