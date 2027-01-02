import { GoRawJSON } from '@polyforge/kernel';
import {
  FIXED_TS,
  NONCE_1,
  NONCE_2,
  SAMPLE_WI_JSON,
  SAMPLE_WI_OBJ,
  ok,
  runContractCases,
  type ContractCase,
  type ContractFixture,
  type TestFn,
} from './harness.mts';

const SIGNED_1 = { machineID: 'mach-1', timestamp: FIXED_TS, nonce: NONCE_1 };
const SIGNED_2 = { machineID: 'mach-1', timestamp: FIXED_TS, nonce: NONCE_2 };

export function registerMachinesContract(test: TestFn, getFixture: () => ContractFixture): void {
  test('contract: signed machine endpoints, waitDuration encoding, and Ed25519 wire signatures', async () => {
    const cases: ContractCase[] = [
      {
        name: 'Heartbeat',
        responses: [ok('{"registered":true,"machine_id":"mach-1","operator_id":"usr_1","machine_face_version":2,"role":"interactive","extra":1}')],
        call: (c) =>
          c.heartbeat({
            machine_id: 'mach-1',
            runtime_version: '0.3.0-dev.29',
            live_wi_ids: [],
            public_key: 'cGs=',
            role: 'interactive',
            capability: { version: 0, methods: ['progress_query'] },
            questions: null,
          }),
        requests: [
          {
            method: 'POST',
            uri: '/api/v1/machines/heartbeat',
            body: {
              machine_id: 'mach-1',
              runtime_version: '0.3.0-dev.29',
              live_wi_ids: [],
              public_key: 'cGs=',
              role: 'interactive',
              capability: { version: 0, methods: ['progress_query'] },
              questions: null,
            },
            signed: SIGNED_1,
          },
        ],
        expect: {
          kind: 'deep',
          value: { registered: true, machine_id: 'mach-1', operator_id: 'usr_1', machine_face_version: 2, role: 'interactive' },
        },
      },
      {
        name: 'Heartbeat nil live ids',
        responses: [ok('{"registered":false}')],
        call: (c) => c.heartbeat({ machine_id: 'mach-1', live_wi_ids: null, questions: null }),
        requests: [{ method: 'POST', uri: '/api/v1/machines/heartbeat', body: { machine_id: 'mach-1', live_wi_ids: null, questions: null }, signed: SIGNED_1 }],
        expect: { kind: 'deep', value: { registered: false } },
      },
      {
        name: 'WriteAttrs slug',
        responses: [ok(SAMPLE_WI_JSON)],
        call: (c) =>
          c.writeAttrs('p#1', {
            key: 'landing',
            value: { pr: 'https://x/1' },
            if: { landing: null },
            owner_message: { words: 'ok', by: 'usr_1', at: 't' },
          }),
        requests: [
          {
            method: 'PATCH',
            uri: '/api/v1/work-items/p%231/attrs',
            body: {
              key: 'landing',
              value: { pr: 'https://x/1' },
              if: { landing: null },
              owner_message: { words: 'ok', by: 'usr_1', at: 't' },
            },
            signed: SIGNED_1,
          },
        ],
        expect: { kind: 'deep', value: SAMPLE_WI_OBJ },
      },
      {
        name: 'WriteAttrs pre-encoded slug',
        responses: [ok(SAMPLE_WI_JSON)],
        call: (c) => c.writeAttrs('p%231', { key: 'k', value: 1 }),
        requests: [{ method: 'PATCH', uri: '/api/v1/work-items/p%231/attrs', body: { key: 'k', value: 1 }, signed: SIGNED_1 }],
        expect: { kind: 'deep', value: SAMPLE_WI_OBJ },
      },
      {
        name: 'WriteAttrs unicode ref',
        responses: [ok('{}')],
        call: (c) => c.writeAttrs('项目#7', { key: 'k', value: 'v' }),
        requests: [{ method: 'PATCH', uri: '/api/v1/work-items/%E9%A1%B9%E7%9B%AE%237/attrs', body: { key: 'k', value: 'v' }, signed: SIGNED_1 }],
        expect: { kind: 'deep', value: {} },
      },
      {
        name: 'Inbox long poll',
        responses: [ok('{"queries":[{"id":"q1","kind":"progress","work_item":"wi_1"}],"messages":null}')],
        call: (c) => c.inbox('queries', 25_000),
        requests: [{ method: 'GET', uri: '/api/v1/machines/inbox?faces=queries&wait=25s', signed: SIGNED_1 }],
        expect: { kind: 'deep', value: { queries: [{ id: 'q1', kind: 'progress', work_item: 'wi_1' }], messages: null } },
      },
      {
        name: 'Inbox no wait',
        responses: [ok('{}')],
        call: (c) => c.inbox('a b&c', 0),
        requests: [{ method: 'GET', uri: '/api/v1/machines/inbox?faces=a+b%26c', signed: SIGNED_1 }],
        expect: { kind: 'deep', value: {} },
      },
      {
        name: 'Inbox fractional wait',
        responses: [ok('{}')],
        call: (c) => c.inbox('messages', 1_500),
        requests: [{ method: 'GET', uri: '/api/v1/machines/inbox?faces=messages&wait=1.5s', signed: SIGNED_1 }],
        expect: { kind: 'deep', value: {} },
      },
      {
        name: 'Inbox minutes',
        responses: [ok('{}')],
        call: (c) => c.inbox('queries', 90_000),
        requests: [{ method: 'GET', uri: '/api/v1/machines/inbox?faces=queries&wait=1m30s', signed: SIGNED_1 }],
        expect: { kind: 'deep', value: {} },
      },
      {
        name: 'AnswerQuery',
        responses: [{ status: 204 }],
        call: (c) =>
          c.answerQuery('q/1', {
            holder_machine: 'mach-1',
            local: true,
            snapshot: new GoRawJSON('{ "s" : 1 }'),
            error: { code: 'CORE-404' },
          }),
        requests: [
          {
            method: 'POST',
            uri: '/api/v1/queries/q%2F1/answer',
            body: { holder_machine: 'mach-1', local: true, snapshot: { s: 1 }, error: { code: 'CORE-404' } },
            signed: SIGNED_1,
          },
        ],
        expect: { kind: 'void' },
      },
      {
        name: 'ProgressQuery',
        responses: [ok('{"holder_machine":"m2","snapshot":{"step":"build"}}')],
        call: (c) => c.progressQuery('p#1', ''),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/p%231/progress-query', body: { work_item: 'p#1' }, signed: SIGNED_1 }],
        expect: { kind: 'deep', value: { holder_machine: 'm2', snapshot: new GoRawJSON('{"step":"build"}') } },
      },
      {
        name: 'ArtifactQuery',
        responses: [ok('{"holder_machine":"m2","artifact":{"path":"a"}}')],
        call: (c) => c.progressQuery('wi_1', 'artifacts/a b.md'),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/wi_1/artifact-query', body: { work_item: 'wi_1', artifact_path: 'artifacts/a b.md' }, signed: SIGNED_1 }],
        expect: { kind: 'deep', value: { holder_machine: 'm2', artifact: { path: 'a' } } },
      },
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: signed lease acquire, renew, release, and lookup endpoints', async () => {
    const cases: ContractCase[] = [
      {
        name: 'AcquireLease',
        responses: [ok('{"kind":"landing","key":"polyforge@main","request_id":"req_1","status":"granted","token":"tok","held_since":"t"}')],
        call: (c) => c.acquireLease('landing', { repo: 'polyforge', branch: 'main', request_id: 'req_1', work_item: 'wi_1', nonce: 'ignored' }),
        requests: [
          {
            method: 'POST',
            uri: '/api/v1/leases/landing/acquire',
            body: { repo: 'polyforge', branch: 'main', request_id: 'req_1', work_item: 'wi_1', nonce: NONCE_1 },
            signed: SIGNED_2,
          },
        ],
        expect: {
          kind: 'deep',
          value: { kind: 'landing', key: 'polyforge@main', request_id: 'req_1', status: 'granted', token: 'tok', held_since: 't' },
        },
      },
      {
        name: 'RenewLease',
        responses: [ok('{"kind":"landing","key":"k","request_id":"req_1","status":"granted"}')],
        call: (c) => c.renewLease('landing', { key: 'k', request_id: 'req_1', work_item: 'wi_1', token: 'tok' }),
        requests: [
          {
            method: 'POST',
            uri: '/api/v1/leases/landing/renew',
            body: { key: 'k', request_id: 'req_1', work_item: 'wi_1', token: 'tok', nonce: NONCE_1 },
            signed: SIGNED_2,
          },
        ],
        expect: { kind: 'deep', value: { kind: 'landing', key: 'k', request_id: 'req_1', status: 'granted' } },
      },
      {
        name: 'ReleaseLease',
        responses: [ok('{"status":"released"}')],
        call: (c) => c.releaseLease('land ing', { key: 'k', request_id: 'req_1', work_item: 'wi_1' }),
        requests: [
          {
            method: 'POST',
            uri: '/api/v1/leases/land%20ing/release',
            body: { key: 'k', request_id: 'req_1', work_item: 'wi_1', nonce: NONCE_1 },
            signed: SIGNED_2,
          },
        ],
        expect: { kind: 'deep', value: { status: 'released' } },
      },
      {
        name: 'LookupLease',
        responses: [ok('{"status":"queued","position":2,"queued_ms":1500}')],
        call: (c) => c.lookupLease('req/1', 'p#1'),
        requests: [{ method: 'GET', uri: '/api/v1/leases/requests/req%2F1?work_item=p%231', signed: SIGNED_1 }],
        expect: { kind: 'deep', value: { status: 'queued', position: 2, queued_ms: 1500 } },
      },
    ];
    await runContractCases(getFixture(), cases);
  });
}
