import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RunsScope } from '@polyforge/contract';
import { allowAll, sessionProject, sessions, type Adapter } from '@polyforge/session/host';

test('sessionProject resolves project across agent, workspace bindings, step, butler, workflow run, and liaison', () => {
  const wsOne = '/ws/shop';
  const wsTwo = '/ws/multi';
  const wsNone = '/ws/empty';
  const bindings: Record<string, string[]> = {
    [wsOne]: ['team/shop'],
    [wsTwo]: ['team/shop', 'team/order'],
    [wsNone]: [],
  };
  const steps = new Map<string, { hub: string; wi: string }>([
    ['step-ticket', { hub: 'team', wi: 'wi_101' }],
    ['step-pruned', { hub: 'team', wi: 'wi_old' }],
    ['step-run', { hub: RunsScope.hub, wi: 'run_1' }],
    ['step-run-none', { hub: RunsScope.hub, wi: 'run_2' }],
  ]);
  const places = new Map<string, string>([
    ['team/wi_101', 'team/shop'],
    [`${RunsScope.hub}/run_1`, 'team/ops'],
  ]);
  const ctx = {
    stepOf: (id: string) => steps.get(id),
    placeOf: (hub: string, wi: string) => places.get(`${hub}/${wi}`),
    workspaceProjects: (cwd: string) => bindings[cwd] ?? [],
  };

  assert.equal(
    sessionProject({
      id: 's-agent',
      cwd: wsTwo,
      agent: { id: 'coder', project: 'team/order' },
    }, ctx),
    'team/order',
  );

  assert.equal(
    sessionProject({
      id: 's-ws-one',
      cwd: wsOne,
      agent: { id: 'review' },
    }, ctx),
    'team/shop',
  );

  assert.equal(
    sessionProject({
      id: 's-ws-two',
      cwd: wsTwo,
      agent: { id: 'review' },
    }, ctx),
    undefined,
  );

  assert.equal(
    sessionProject({
      id: 's-ws-none',
      cwd: wsNone,
    }, ctx),
    undefined,
  );

  assert.equal(
    sessionProject({
      id: 'step-ticket',
      cwd: wsTwo,
      dispatch: 'step',
    }, ctx),
    'team/shop',
  );

  assert.equal(
    sessionProject({
      id: 'step-pruned',
      cwd: wsOne,
      dispatch: 'step',
    }, ctx),
    undefined,
  );

  assert.equal(
    sessionProject({
      id: 'step-run',
      cwd: wsNone,
      dispatch: 'step',
    }, ctx),
    'team/ops',
  );

  assert.equal(
    sessionProject({
      id: 'step-run-none',
      cwd: wsOne,
      dispatch: 'step',
    }, ctx),
    undefined,
  );

  assert.equal(
    sessionProject({
      id: 'butler-ticket',
      cwd: wsTwo,
      butler: { cell: 'team', project: 'shop', wi: 'wi_101' },
    }, ctx),
    'team/shop',
  );

  assert.equal(
    sessionProject({
      id: 'butler-run',
      cwd: wsNone,
      butler: { cell: RunsScope.hub, project: RunsScope.project, wi: 'run_1' },
    }, ctx),
    'team/ops',
  );

  assert.equal(
    sessionProject({
      id: 's-liaison',
      cwd: wsOne,
      agent: { id: 'liaison' },
    }, ctx),
    undefined,
  );

  assert.equal(
    sessionProject({
      step: 'team/wi_101/code',
    }, ctx),
    'team/shop',
  );

  assert.equal(
    sessionProject({
      project: 'team/shop',
    }, ctx),
    'team/shop',
  );
});

test('pages projectFor without an explicit project delegates to the same sessionProject rules', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-dash-project-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const wsOne = join(root, 'one');
  const wsTwo = join(root, 'two');
  mkdirSync(wsOne, { recursive: true });
  mkdirSync(wsTwo, { recursive: true });

  const stubAdapter: Adapter = {
    available: async () => true,
    accessCapability: async () => ({ refusal: () => undefined }),
    async start() {
      return {
        access: () => allowAll,
        options: () => ({ busy: false }),
        async configure() {},
        async prompt() {},
        async abort() {},
        async answer() {},
        close() {},
      };
    },
  };

  const service = sessions({
    state,
    workspace: root,
    adapters: { pi: stubAdapter, claude: stubAdapter },
    workspaces: {
      of: cwd => (cwd === wsOne || cwd === wsTwo ? cwd : undefined),
      projects: async path => (path === wsOne ? ['team/shop'] : ['team/shop', 'team/order']),
      pairs: () => [],
      protectedPath: () => false,
      disabledAt: () => undefined,
      deletedAt: () => undefined,
    },
    publish() {},
  });
  t.after(() => service.stopTimers());

  assert.equal(await service.projectFor({ cwd: wsOne }, undefined), 'team/shop');
  assert.equal(await service.projectFor({ cwd: wsTwo }, undefined), undefined);
  assert.equal(
    await service.projectFor({ cwd: wsTwo, agent: { id: 'coder', name: '写代码', project: 'team/order', prompt: '' } }, undefined),
    'team/order',
  );
  assert.equal(
    await service.projectFor({ cwd: wsOne, agent: { id: 'liaison', name: '联络员', prompt: '' } }, undefined),
    'team/shop',
  );
  assert.equal(
    await service.projectFor({ id: 'step-pruned', cwd: wsOne, dispatch: 'step' }, undefined),
    'team/shop',
  );
  assert.equal(await service.projectFor({ cwd: wsTwo }, 'order'), 'team/order');
});
