import {
  SAMPLE_WI_JSON,
  SAMPLE_WI_OBJ,
  ok,
  runContractCases,
  type ContractCase,
  type ContractFixture,
  type TestFn,
} from './harness.mts';

export function registerAdminContract(test: TestFn, getFixture: () => ContractFixture): void {
  test('contract: memory search keyword/browse, get, and raw content', async () => {
    const cases: ContractCase[] = [
      {
        name: 'SearchMemories keyword',
        responses: [ok('{"items":[]}')],
        call: (c) => c.searchMemories({ project: 'p', q: 'landing lock', type: 'doc.design', tags: ['a', 'b c'], limit: 20, match: 'any', writerKind: 'step' }),
        requests: [{ method: 'GET', uri: '/api/v1/memories/search?excerpt=120&limit=20&match=any&project=p&q=landing+lock&tags=a%2Cb+c&type=doc.design&writer_kind=step' }],
        expect: { kind: 'json', value: { items: [] } },
      },
      {
        name: 'SearchMemories browse',
        responses: [ok('{"items":[],"total":0}')],
        call: (c) => c.searchMemories({ project: 'p', sort: 'updated', after: 'cur' }),
        requests: [{ method: 'GET', uri: '/api/v1/memories/search?after=cur&excerpt=120&project=p&sort=updated' }],
        expect: { kind: 'json', value: { items: [], total: 0 } },
      },
      {
        name: 'GetMemory',
        responses: [ok('{"id":"mem_1"}')],
        call: (c) => c.getMemory('mem/1'),
        requests: [{ method: 'GET', uri: '/api/v1/memories/mem%2F1' }],
        expect: { kind: 'json', value: { id: 'mem_1' } },
      },
      {
        name: 'GetMemoryContent',
        responses: [{ status: 200, headers: [['Content-Type', 'text/markdown; charset=utf-8']], body: '# Title\n\nbody  \n' }],
        call: (c) => c.getMemoryContent('mem 1'),
        requests: [{ method: 'GET', uri: '/api/v1/memories/mem%201?format=content' }],
        expect: { kind: 'raw', value: '# Title\n\nbody  \n' },
      },
      {
        name: 'GetMemoryContent empty',
        responses: [{ status: 200, headers: [['Content-Type', 'text/markdown']], body: '' }],
        call: (c) => c.getMemoryContent('mem_1'),
        requests: [{ method: 'GET', uri: '/api/v1/memories/mem_1?format=content' }],
        expect: { kind: 'raw', value: Buffer.alloc(0) },
      },
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: users, API keys, projects lifecycle, admin backup, and machines endpoints', async () => {
    const cases: ContractCase[] = [
      {
        name: 'CreateUser',
        responses: [ok('{"id":"usr_2"}', 201)],
        call: (c) => c.createUser({ display_name: 'Ann', email: 'a@x', user_type: 'human', role: 'writer' }),
        requests: [{ method: 'POST', uri: '/api/v1/users', body: { display_name: 'Ann', email: 'a@x', user_type: 'human', role: 'writer' } }],
        expect: { kind: 'json', value: { id: 'usr_2' } },
      },
      { name: 'ListUsers', responses: [ok('{"items":[]}')], call: (c) => c.listUsers(), requests: [{ method: 'GET', uri: '/api/v1/users' }], expect: { kind: 'json', value: { items: [] } } },
      { name: 'GetUser', responses: [ok('{}')], call: (c) => c.getUser('usr 2'), requests: [{ method: 'GET', uri: '/api/v1/users/usr%202' }], expect: { kind: 'json', value: {} } },
      { name: 'PatchUser', responses: [ok('{}')], call: (c) => c.patchUser('usr_2', { role: 'admin' }), requests: [{ method: 'PATCH', uri: '/api/v1/users/usr_2', body: { role: 'admin' } }], expect: { kind: 'json', value: {} } },
      { name: 'SearchUsers', responses: [ok('{"items":[]}')], call: (c) => c.searchUsers('a b&c'), requests: [{ method: 'GET', uri: '/api/v1/users/search?q=a+b%26c' }], expect: { kind: 'json', value: { items: [] } } },
      { name: 'Me', responses: [ok('{"id":"usr_1"}')], call: (c) => c.me(), requests: [{ method: 'GET', uri: '/api/v1/me' }], expect: { kind: 'json', value: { id: 'usr_1' } } },
      {
        name: 'CreateApiKey',
        responses: [ok('{"key":"pfk_x"}', 201)],
        call: (c) => c.createApiKey({ user_id: 'usr_2', name: 'ci', project_id: 'prj_1' }),
        requests: [{ method: 'POST', uri: '/api/v1/api-keys', body: { user_id: 'usr_2', name: 'ci', project_id: 'prj_1' } }],
        expect: { kind: 'json', value: { key: 'pfk_x' } },
      },
      {
        name: 'CreateApiKey unscoped',
        responses: [ok('{}', 201)],
        call: (c) => c.createApiKey({ user_id: 'usr_2', project_id: null }),
        requests: [{ method: 'POST', uri: '/api/v1/api-keys', body: { user_id: 'usr_2' } }],
        expect: { kind: 'json', value: {} },
      },
      { name: 'ListApiKeys', responses: [ok('[]')], call: (c) => c.listApiKeys(), requests: [{ method: 'GET', uri: '/api/v1/api-keys' }], expect: { kind: 'json', value: [] } },
      { name: 'RevokeApiKey', responses: [ok('{}')], call: (c) => c.revokeApiKey('key_1'), requests: [{ method: 'DELETE', uri: '/api/v1/api-keys/key_1' }], expect: { kind: 'json', value: {} } },
      {
        name: 'CreateProject',
        responses: [ok('{}', 201)],
        call: (c) => c.createProject({ name: 'p', description: 'd', repos: [{ name: 'r', url: 'https://x/r.git' }] }),
        requests: [{ method: 'POST', uri: '/api/v1/projects', body: { name: 'p', description: 'd', repos: [{ name: 'r', url: 'https://x/r.git' }] } }],
        expect: { kind: 'json', value: {} },
      },
      { name: 'ListProjects', responses: [ok('[]')], call: (c) => c.listProjects(false), requests: [{ method: 'GET', uri: '/api/v1/projects' }], expect: { kind: 'json', value: [] } },
      { name: 'ListProjects with deactivated', responses: [ok('[]')], call: (c) => c.listProjects(true), requests: [{ method: 'GET', uri: '/api/v1/projects?include_deactivated=1' }], expect: { kind: 'json', value: [] } },
      { name: 'ListDeletedProjects', responses: [ok('[]')], call: (c) => c.listDeletedProjects(), requests: [{ method: 'GET', uri: '/api/v1/projects?deleted=1' }], expect: { kind: 'json', value: [] } },
      { name: 'GetProject', responses: [ok('{}')], call: (c) => c.getProject('p/q'), requests: [{ method: 'GET', uri: '/api/v1/projects/p%2Fq' }], expect: { kind: 'json', value: {} } },
      {
        name: 'PatchProject',
        responses: [ok('{}')],
        call: (c) => c.patchProject('p', { description: '', members: [{ user_id: 'usr_2', role: 'writer' }], remove_members: [], repos: null }),
        requests: [{ method: 'PATCH', uri: '/api/v1/projects/p', body: { description: '', members: [{ user_id: 'usr_2', role: 'writer' }], remove_members: [] } }],
        expect: { kind: 'json', value: {} },
      },
      { name: 'PatchProject empty', responses: [ok('{}')], call: (c) => c.patchProject('p', {}), requests: [{ method: 'PATCH', uri: '/api/v1/projects/p', rawBody: '{}', contentType: 'application/json' }], expect: { kind: 'json', value: {} } },
      { name: 'DeleteProject dry run', responses: [ok('{}')], call: (c) => c.deleteProject('p', true), requests: [{ method: 'DELETE', uri: '/api/v1/projects/p?dry_run=1' }], expect: { kind: 'json', value: {} } },
      { name: 'DeleteProject', responses: [ok('{}')], call: (c) => c.deleteProject('p', false), requests: [{ method: 'DELETE', uri: '/api/v1/projects/p' }], expect: { kind: 'json', value: {} } },
      { name: 'SoftDeleteProject', responses: [ok('{}')], call: (c) => c.softDeleteProject('p'), requests: [{ method: 'POST', uri: '/api/v1/projects/p/delete', headers: { 'content-length': '0' }, absentHeaders: ['content-type'] }], expect: { kind: 'json', value: {} } },
      { name: 'SoftDeleteProject dry run', responses: [ok('{}')], call: (c) => c.softDeleteProject('p/q', true), requests: [{ method: 'POST', uri: '/api/v1/projects/p%2Fq/delete?dry_run=1', headers: { 'content-length': '0' }, absentHeaders: ['content-type'] }], expect: { kind: 'json', value: {} } },
      { name: 'DeactivateProject', responses: [ok('{}')], call: (c) => c.deactivateProject('p'), requests: [{ method: 'POST', uri: '/api/v1/projects/p/deactivate', headers: { 'content-length': '0' }, absentHeaders: ['content-type'] }], expect: { kind: 'json', value: {} } },
      { name: 'RestoreProject', responses: [ok('{}')], call: (c) => c.restoreProject('p'), requests: [{ method: 'POST', uri: '/api/v1/projects/p/restore', headers: { 'content-length': '0' }, absentHeaders: ['content-type'] }], expect: { kind: 'json', value: {} } },
      { name: 'Backup', responses: [ok('{"path":"/x"}')], call: (c) => c.backup(), requests: [{ method: 'POST', uri: '/api/v1/admin/backup', rawBody: '{}', contentType: 'application/json' }], expect: { kind: 'json', value: { path: '/x' } } },
      { name: 'ListMachinesRaw', responses: [ok('{"machines":[]}')], call: (c) => c.listMachinesRaw(), requests: [{ method: 'GET', uri: '/api/v1/machines' }], expect: { kind: 'raw', value: '{"machines":[]}' } },
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: session lifecycle, resume-parked, transition, and machine rekey', async () => {
    const cases: ContractCase[] = [
      {
        name: 'SessionClaim',
        responses: [ok(`{"claim":{"work_item_id":"wi_1","session_fingerprint":"fp","machine_id":"mach-1","bundle_name":"develop","claimed_at":"t"},"work_item":${SAMPLE_WI_JSON}}`)],
        call: (c) => c.sessionClaim({ work_item_id: 'p#1', session_id: 'sess', machine_id: 'mach-1' }),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/p%231/claim', body: { work_item_id: 'p#1', session_id: 'sess', machine_id: 'mach-1' } }],
        expect: {
          kind: 'deep',
          value: {
            claim: { work_item_id: 'wi_1', session_fingerprint: 'fp', machine_id: 'mach-1', bundle_name: 'develop', claimed_at: 't' },
            work_item: SAMPLE_WI_OBJ,
          },
        },
      },
      {
        name: 'SessionAttach',
        responses: [ok('{}')],
        call: (c) => c.sessionAttach('wi_1', { work_item_id: 'wi_1', session_id: 's', machine_id: 'm' }),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/wi_1/session-attach', body: { work_item_id: 'wi_1', session_id: 's', machine_id: 'm' } }],
        expect: { kind: 'deep', value: {} },
      },
      {
        name: 'ForceEndSession',
        responses: [ok('{}')],
        call: (c) => c.forceEndSession('wi_1', 'stuck <machine>'),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/wi_1/force-end-session', body: { reason: 'stuck <machine>' } }],
        expect: { kind: 'void' },
      },
      {
        name: 'SessionVerify',
        responses: [ok('{"work_item_id":"wi_1","matches":true,"status":"running","clean_pause":false}')],
        call: (c) => c.sessionVerify('wi_1', 'sess'),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/wi_1/session-verify', body: { session_id: 'sess' } }],
        expect: { kind: 'deep', value: { work_item_id: 'wi_1', matches: true, status: 'running', clean_pause: false } },
      },
      {
        name: 'SessionEnd',
        responses: [{ status: 204 }],
        call: (c) => c.sessionEnd('wi_1', { session_id: 's', status: 'paused', clean_pause: true, head_sha: 'abc', attrs: { z: 1, a: 2 } }),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/wi_1/session-end', body: { session_id: 's', status: 'paused', clean_pause: true, head_sha: 'abc', attrs: { z: 1, a: 2 } } }],
        expect: { kind: 'void' },
      },
      {
        name: 'ResumeParkedWorkItem',
        responses: [ok('{}')],
        call: (c) => c.resumeParkedWorkItem('p#1', { to: 'ready' }),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/p%231/resume-parked', body: { to: 'ready' } }],
        expect: { kind: 'json', value: {} },
      },
      {
        name: 'ResumeParkedWorkItem to draft',
        responses: [ok('{}')],
        call: (c) => c.resumeParkedWorkItem('p#1', { to: 'draft', accept_lost_work: true }),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/p%231/resume-parked', body: { to: 'draft', accept_lost_work: true } }],
        expect: { kind: 'json', value: {} },
      },
      {
        name: 'TransitionWorkItem',
        responses: [ok('{}')],
        call: (c) => c.transitionWorkItem('p#1', { from: 'draft', to: 'ready', note: 'filed' }),
        requests: [{ method: 'POST', uri: '/api/v1/work-items/p%231/transition', body: { from: 'draft', to: 'ready', note: 'filed' } }],
        expect: { kind: 'json', value: {} },
      },
      {
        name: 'RekeyMachine',
        responses: [ok('{}')],
        call: (c) => c.rekeyMachine('mach 1', 'cGs='),
        requests: [{ method: 'POST', uri: '/api/v1/machines/mach%201/rekey', body: { public_key: 'cGs=' } }],
        expect: { kind: 'json', value: {} },
      },
      {
        name: 'RekeyMachine slash escape',
        responses: [ok('{}')],
        call: (c) => c.rekeyMachine('mach/1', 'cGs='),
        requests: [{ method: 'POST', uri: '/api/v1/machines/mach%2F1/rekey', body: { public_key: 'cGs=' } }],
        expect: { kind: 'json', value: {} },
      },
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: messaging, group membership nil serialization, and verbatim/empty Acknowledge', async () => {
    const cases: ContractCase[] = [
      {
        name: 'SendMessage',
        responses: [ok('{}', 201)],
        call: (c) => c.sendMessage({ to: 'usr_2', text: 'hi & bye', about_wi: 'p#1' }),
        requests: [{ method: 'POST', uri: '/api/v1/messages', body: { to: 'usr_2', text: 'hi & bye', about_wi: 'p#1' } }],
        expect: { kind: 'json', value: {} },
      },
      {
        name: 'SendMessage with images',
        responses: [ok('{}')],
        call: (c) => c.sendMessage({ conversation_id: 'conv_1', text: '[图片]', images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }, { mime: 'image/gif', data: 'R0lGODlh' }] }),
        requests: [{ method: 'POST', uri: '/api/v1/messages', body: { conversation_id: 'conv_1', text: '[图片]', images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }, { mime: 'image/gif', data: 'R0lGODlh' }] } }],
        expect: { kind: 'json', value: {} },
      },
      { name: 'ListConversations', responses: [ok('{"items":[]}')], call: (c) => c.listConversations(), requests: [{ method: 'GET', uri: '/api/v1/conversations' }], expect: { kind: 'json', value: { items: [] } } },
      { name: 'GetConversation', responses: [ok('{}')], call: (c) => c.getConversation('conv_1'), requests: [{ method: 'GET', uri: '/api/v1/conversations/conv_1' }], expect: { kind: 'json', value: {} } },
      {
        name: 'CreateGroup',
        responses: [ok('{}', 201)],
        call: (c) => c.createGroup({ name: 'g', members: null }),
        requests: [{ method: 'POST', uri: '/api/v1/conversations', rawBody: '{"name":"g","members":null}', contentType: 'application/json' }],
        expect: { kind: 'json', value: {} },
      },
      {
        name: 'AddGroupMembers',
        responses: [ok('{}')],
        call: (c) => c.addGroupMembers('conv_1', ['usr_2', 'usr_3']),
        requests: [{ method: 'POST', uri: '/api/v1/conversations/conv_1/members', rawBody: '{"members":["usr_2","usr_3"]}', contentType: 'application/json' }],
        expect: { kind: 'json', value: {} },
      },
      {
        name: 'AddGroupMembers nil',
        responses: [ok('{}')],
        call: (c) => c.addGroupMembers('conv_1', null),
        requests: [{ method: 'POST', uri: '/api/v1/conversations/conv_1/members', rawBody: '{"members":null}', contentType: 'application/json' }],
        expect: { kind: 'json', value: {} },
      },
      {
        name: 'LeaveGroup',
        responses: [ok('{}')],
        call: (c) => c.leaveGroup('conv_1'),
        requests: [{ method: 'POST', uri: '/api/v1/conversations/conv_1/leave', headers: { 'content-length': '0' }, absentHeaders: ['content-type'] }],
        expect: { kind: 'json', value: {} },
      },
      { name: 'DeleteGroup', responses: [ok('{}')], call: (c) => c.deleteGroup('conv_1'), requests: [{ method: 'DELETE', uri: '/api/v1/conversations/conv_1' }], expect: { kind: 'json', value: {} } },
      {
        name: 'ProjectContacts',
        responses: [ok('{"contacts":[{"user_id":"usr_2","display_name":"Ann"}]}')],
        call: (c) => c.projectContacts('p'),
        requests: [{ method: 'GET', uri: '/api/v1/projects/p/members' }],
        expect: { kind: 'deep', value: [{ display_name: 'Ann' }] },
      },
      { name: 'ListMessages', responses: [ok('{"items":[]}')], call: (c) => c.listMessages('conv_1', 3, 9, 20), requests: [{ method: 'GET', uri: '/api/v1/conversations/conv_1/messages?after=3&before=9&limit=20' }], expect: { kind: 'json', value: { items: [] } } },
      { name: 'ListMessages unbounded', responses: [ok('{"items":[]}')], call: (c) => c.listMessages('conv_1', 0, -1, 0), requests: [{ method: 'GET', uri: '/api/v1/conversations/conv_1/messages' }], expect: { kind: 'json', value: { items: [] } } },
      { name: 'GetMessage', responses: [ok('{}')], call: (c) => c.getMessage('msg_1'), requests: [{ method: 'GET', uri: '/api/v1/messages/msg_1' }], expect: { kind: 'json', value: {} } },
      {
        name: 'Acknowledge keeps the body verbatim',
        responses: [ok(' {"seq": 7}\n')],
        call: (c) => c.acknowledge('conv_1', 7),
        requests: [{ method: 'POST', uri: '/api/v1/messages/ack', body: { conversation_id: 'conv_1', seq: 7 } }],
        expect: { kind: 'raw', value: ' {"seq": 7}\n' },
      },
      {
        name: 'Acknowledge empty',
        responses: [{ status: 204 }],
        call: (c) => c.acknowledge('conv_1', 7),
        requests: [{ method: 'POST', uri: '/api/v1/messages/ack', body: { conversation_id: 'conv_1', seq: 7 } }],
        expect: { kind: 'raw', value: Buffer.alloc(0) },
      },
    ];
    await runContractCases(getFixture(), cases);
  });
}
