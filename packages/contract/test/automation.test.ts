import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AUTOMATION_RUN_ENV,
  DEFAULT_EVENT_TOPIC,
  EVENT_DATA_MAX_BYTES,
  EVENT_TOPIC_MAX_LENGTH,
  automationAuthoringId,
  automationDraftDir,
  eventFromAddress,
  eventSendId,
  isEventSendId,
  isValidEventTopic,
  normalizeEventTopic,
  parseEventSendId,
} from '../src/index.ts';

test('automation constants and topic validation enforce allowed characters and max length', () => {
  assert.equal(automationAuthoringId, 'automation-authoring');
  assert.equal(automationDraftDir, 'automation-drafts');
  assert.equal(AUTOMATION_RUN_ENV, 'PF_AUTOMATION_RUN');
  assert.equal(DEFAULT_EVENT_TOPIC, 'default');
  assert.equal(EVENT_TOPIC_MAX_LENGTH, 64);
  assert.equal(EVENT_DATA_MAX_BYTES, 16 * 1024);

  assert.equal(isValidEventTopic('github.review_pr-1'), true);
  assert.equal(isValidEventTopic('a'.repeat(64)), true);
  assert.equal(isValidEventTopic('a'.repeat(65)), false);
  assert.equal(isValidEventTopic(''), false);
  assert.equal(isValidEventTopic('bad topic'), false);
  assert.equal(isValidEventTopic('bad/topic'), false);
  assert.equal(isValidEventTopic('bad:topic'), false);
  assert.equal(isValidEventTopic('中文'), false);

  assert.equal(normalizeEventTopic(undefined), 'default');
  assert.equal(normalizeEventTopic(''), 'default');
  assert.equal(normalizeEventTopic('github.pr'), 'github.pr');
  assert.equal(normalizeEventTopic('bad topic'), undefined);
});

test('event sendId and from address round-trip cleanly', () => {
  const sendId = eventSendId('evt_123', 'lst_abc');
  assert.equal(sendId, 'event:lst_abc:evt_123');
  assert.equal(isEventSendId(sendId), true);
  assert.equal(isEventSendId('timer:t1:123'), false);
  assert.deepEqual(parseEventSendId(sendId), { listenerId: 'lst_abc', eventId: 'evt_123' });
  const numbered = eventSendId('evt_123', 'lst_abc', '1-2');
  assert.equal(numbered, 'event:lst_abc:evt_123:1-2');
  assert.deepEqual(parseEventSendId(numbered), { listenerId: 'lst_abc', eventId: 'evt_123', attempt: '1-2' });
  assert.equal(parseEventSendId('event:bad'), undefined);
  assert.equal(parseEventSendId('event::evt_1'), undefined);
  assert.equal(parseEventSendId('event:lst_abc:evt_123:'), undefined);
  assert.equal(eventFromAddress('github.review'), 'event:github.review');
});
