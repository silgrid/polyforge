// carries: v0.3.0/workstation/service/settings-service.ts
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createSettingsService } from '../settings-service.ts';

async function setup(context: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'pf-station-settings-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'fake-pf');
  const configHome = join(cwd, 'config');
  const configDir = join(configHome, 'polyforge');
  await mkdir(configDir, { recursive: true });
  const previous = process.env.XDG_CONFIG_HOME;
  const previousHome = process.env.HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  // Pi's configuration is read from its default ~/.pi/agent.
  process.env.HOME = cwd;
  context.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  await copyFile(new URL('./fixtures/pf-settings.mjs', import.meta.url), bin);
  await chmod(bin, 0o700);
  const service = createSettingsService({ bin, cwd, piBin: bin });
  const trace = async () => (await readFile(join(cwd, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  return { cwd, configDir, service, trace };
}
const verify = () => {};
const newCell = { kind: 'cell-add', id: 'second', server: 'https://Hub-2.example.test:443/', apiKey: 'fixture-add-key' };

test('projects the native catalog and pf settings without secrets and checks auth again after reads', async context => {
  const { service, trace } = await setup(context);
  const data = await service.read(verify);
  assert.equal(data.version, 'v0.2.27');
  assert.equal('capabilities' in data, false);
  assert.equal(data.issues.station, undefined);
  assert.equal(data.canAddCells, true);
  assert.equal(data.issues.cellAdd, undefined);
  assert.equal(data.cells?.[0]?.limit, 2);
  assert.equal(data.tiers?.[0]?.candidates[0], 'pi:fixture/swift:high');
  assert.equal(data.workflows?.[2]?.steps[1]?.effective[0]?.project, 'docs');
  assert.equal(data.workflows?.[2]?.configPath, '/fixture/work/.polyforge/workflows/docs-check/workflow.yaml');
  assert.equal(data.cells?.[0]?.stepTimeout, null);
  assert.equal(data.cells?.[0]?.stallWindow, null);
  const known = { id: 'swift', name: 'Fast Model', contextTokens: 16000, imageInput: true, inputPrice: 2.5, outputPrice: 4,
    reasoning: true, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] };
  const disabled = { id: 'swift', name: 'Gateway Model', reasoning: false, efforts: ['off'], imageInput: false };
  const unreported = { id: 'looks-like-reasoning', name: 'Unreported Model' };
  assert.deepEqual(data.connections?.[0]?.models, [known]);
  assert.deepEqual(data.connections?.[1]?.models, [disabled, unreported]);
  assert.equal(data.harnessDefaults?.[0]?.model, 'fixture / swift');
  assert.equal(data.harnessDefaults?.[0]?.effort, 'medium');
  assert.deepEqual(data.harnessCatalogs, { pi: [
    { provider: 'fixture', ...known }, { provider: 'gateway-fixture', ...disabled }, { provider: 'gateway-fixture', ...unreported },
  ] });
  assert.deepEqual(data.piAuthorizations, []);
  assert.doesNotMatch(JSON.stringify(data), /fixture-secret|apiKey|api_key/);
  const calls = await trace();
  assert.equal(calls.length, 6);
  assert.ok(calls.some(argv => argv.join(' ') === '--json --profile default config list'));
  assert.ok(calls.some(argv => argv.includes('--no-session') && argv.includes('--no-extensions')));
  await assert.rejects(service.read(() => { throw new Error('revoked'); }), /revoked/);
});

test('keeps unavailable and empty catalogs distinct and does not create or repair Pi auth storage', async context => {
  const { cwd } = await setup(context);
  const unavailable = createSettingsService({ bin: '', cwd, probePi: false, catalogClaude: async () => { throw new Error('fixture-secret'); } });
  const empty = createSettingsService({ bin: '', cwd, probePi: false, catalogClaude: async () => ({ models: [] }) });
  const dir = join(cwd, '.pi', 'agent');
  const path = join(dir, 'auth.json');
  const missing = await unavailable.read(verify);
  assert.equal(missing.harnessCatalogs, undefined);
  assert.deepEqual(missing.piAuthorizations, []);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await mkdir(dir, { recursive: true });
  const malformed = '{"provider":{"key":"fixture-secret"';
  await writeFile(path, malformed);
  const result = await empty.read(verify);
  assert.deepEqual(result.harnessCatalogs, { claude: [] });
  assert.equal(result.piAuthorizations, undefined);
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret/);
  assert.equal(await readFile(path, 'utf8'), malformed);
});

test('projects Claude effort metadata while keeping internal catalog fields private', async context => {
  const { cwd } = await setup(context);
  const service = createSettingsService({ bin: '', cwd, probePi: false, catalogClaude: async () => ({ models: [
    { id: 'reported', name: 'Reported', efforts: ['low'], resolvedModel: 'fixture-secret' },
    { id: 'disabled', name: 'Disabled', efforts: [] },
    { id: 'unknown', name: 'Unknown' },
  ] }) });
  const data = await service.read(verify);
  assert.deepEqual(data.harnessCatalogs, { claude: [
    { id: 'reported', name: 'Reported', efforts: ['low'] }, { id: 'disabled', name: 'Disabled', efforts: [] },
    { id: 'unknown', name: 'Unknown' },
  ] });
  assert.doesNotMatch(JSON.stringify(data), /fixture-secret|resolvedModel/);
});

test('projects lane descriptions, gate rewinds, rewind-only steps and step tiers from pf workflows', async context => {
  const { service } = await setup(context);
  const [develop, integrate, custom] = (await service.read(verify)).workflows ?? [];
  assert.deepEqual(develop, { id: 'develop', name: 'develop', description: 'Fixture develop lane.', maxRewinds: 3,
    rewind: [{ from: 'review', to: 'build' }, { from: 'merge', to: 'sync' }],
    configPath: '/fixture/workflows/develop/workflow.yaml', steps: [
      { id: 'build', candidates: undefined, skippable: false, effective: [] },
      { id: 'review', candidates: undefined, skippable: false, effective: [], gate: true },
      { id: 'sync', candidates: undefined, skippable: false, effective: [], tier: 'cheap' },
      { id: 'merge', candidates: undefined, skippable: false, effective: [], tier: 'cheap', gate: true },
    ] });
  assert.deepEqual(integrate?.steps.filter(step => step.rewindOnly).map(step => step.id), ['repair', 'review']);
  assert.deepEqual(integrate?.rewind, [{ from: 'review', to: 'repair' }, { from: 'full-gate', to: 'repair' }]);
  // A lane without a description or any gate still reports its (empty) rewind list.
  assert.equal(custom?.description, undefined);
  assert.deepEqual(custom?.rewind, []);
});

test('edits Cell step and stall timeouts with pf CAS and confirms the normalized readback', async context => {
  const { service, trace } = await setup(context);
  const step = { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m', expected: null };
  for (const invalid of [{ value: '0s' }, { value: '-5m' }, { value: '45' }, { value: '1d' }, { key: 'heartbeat_every' },
    { id: 'Bad' }, { value: null }, { extra: 1 }]) {
    await assert.rejects(service.write({ ...step, ...invalid }, verify), (error: { status?: number }) => error.status === 400);
  }
  await assert.rejects(service.write({ ...step, key: 'stall_window', value: '0m' }, verify), (error: { status?: number }) => error.status === 400);
  await assert.rejects(trace(), { code: 'ENOENT' });
  assert.deepEqual(await service.write(step, verify), { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m0s' });
  await assert.rejects(service.write(step, verify), /已变化/);
  const stall = { kind: 'cell-timeout', id: 'default', key: 'stall_window', value: '-1m', expected: null };
  assert.equal((await service.write(stall, verify)).value, '-1m0s');
  const read = await service.read(verify);
  assert.equal(read.cells?.[0]?.stepTimeout, '45m0s');
  assert.equal(read.cells?.[0]?.stallWindow, '-1m0s');
  assert.equal((await service.write({ ...step, value: null, expected: '45m' }, verify)).value, null);
  assert.deepEqual((await trace()).filter(argv => argv.includes('--expect-hash')).map(argv => argv.slice(4, 7).join(' ')),
    ['set step_timeout 45m', 'set stall_window -1m', 'unset step_timeout --expect-hash']);
  await assert.rejects(service.write({ ...stall, value: '5m', expected: '-1m' }, () => { throw new Error('revoked'); }), /revoked/);
});

test('finds the capability tiers and lane steps that name a Pi model, by provider or bare id, with or without an effort', async context => {
  const { cwd, service, trace } = await setup(context);
  // The fixture's tier strong and docs-check's review chain for project docs both run pi:fixture/swift:high.
  assert.deepEqual(await service.modelReferences('fixture', 'swift'), ['能力档 strong', 'Workflow docs-check · 步骤 review']);
  assert.deepEqual(await service.modelReferences('gateway-fixture', 'swift'), []);
  assert.deepEqual(await service.modelReferences('fixture', 'swift:high'), []);
  await writeFile(join(cwd, 'fake-state.json'), JSON.stringify({ limit: 2, tiers: { quick: ['claude:swift', 'pi: swift : low'], spare: ['pi:fixture/other'] } }));
  assert.deepEqual(await service.modelReferences('polyforge-gateway', 'swift'), ['能力档 quick']);
  assert.deepEqual((await trace()).map(argv => argv.slice(1, 3).join(' ')).slice(0, 2).sort(), ['config list', 'workflows --cwd']);
  const unconfigured = createSettingsService({ bin: '', cwd, probePi: false });
  assert.equal(await unconfigured.modelReferences('fixture', 'swift'), undefined);
});

test('refuses a Cell timeout that keeps the same duration with its own message', async context => {
  const { service } = await setup(context);
  const step = { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m', expected: null };
  assert.equal((await service.write(step, verify)).value, '45m0s');
  for (const same of ['2700s', '0h45m', '45m0s']) {
    await assert.rejects(service.write({ ...step, value: same, expected: '45m0s' }, verify),
      (error: { status?: number; message?: string }) => error.status === 400 && error.message === '时长未变化，无需保存。');
  }
  await assert.rejects(service.write({ ...step, value: null, expected: null }, verify), /无需保存/);
  assert.equal((await service.write({ ...step, value: '1h30m', expected: '45m' }, verify)).value, '1h30m');
});

test('accepts real CLI validation failures and strips raw diagnostic text', async context => {
  const { service } = await setup(context);
  assert.deepEqual(await service.validate(verify), {
    ok: false, contract: 1, lanes: [{ name: 'broken', ok: false, errors: [{ code: 'WFC-110', line: 2, path: 'steps' }] }],
  });
});

test('reads component versions without invoking upgrade or rollback', async context => {
  const { service, trace } = await setup(context);
  assert.deepEqual(await service.checkComponents(verify), { current: 'v0.2.27', latest: 'v0.2.27', previous: 'v0.2.26' });
  const calls = await trace();
  assert.deepEqual(calls.map(argv => argv.join(' ')).sort(), ['--json components check', '--json components status']);
});

test('saves with pf CAS and projects the applied receipt, then rejects stale edits', async context => {
  const { service, trace } = await setup(context);
  const change = { kind: 'cell-limit', id: 'default', limit: 3, expected: 2 };
  assert.equal((await service.write(change, verify)).cell?.limit, 3);
  await assert.rejects(service.write({ ...change, limit: 4 }, verify), /已变化/);
  assert.equal((await service.write({ ...change, limit: 0, expected: 3 }, verify)).cell?.limit, 0);
  const tier = { kind: 'tier', id: 'strong', expected: ['pi:fixture/swift:high'], candidates: ['claude:sonnet:medium'] };
  assert.deepEqual((await service.write(tier, verify)).tier?.candidates, ['claude:sonnet:medium']);
  await assert.rejects(service.write(tier, verify), /已变化/);
  assert.equal((await trace()).filter(argv => argv.includes('--expect-hash')).length, 3);
});

test('distinguishes pending reload, unknown outcome, and expired auth', async context => {
  const { cwd, service, trace } = await setup(context);
  const tier = { kind: 'tier', id: 'strong', expected: ['pi:fixture/swift:high'], candidates: ['claude:sonnet:low'] };
  await assert.rejects(service.write(tier, () => { throw new Error('revoked'); }), /revoked/);
  assert.ok(!(await trace()).some(argv => argv.includes('--expect-hash')));
  await writeFile(join(cwd, 'write-failed'), '1');
  await assert.rejects(service.write(tier, verify), /无法确认能力档写入结果/);
  await rm(join(cwd, 'write-failed'));
  await writeFile(join(cwd, 'pending'), '1');
  await assert.rejects(service.write(tier, verify), /能力档已写入，但无法确认已生效/);
  assert.deepEqual((await service.read(verify)).tiers?.[0]?.candidates, tier.candidates);
});

test('adds a Cell via stdin and only returns the registered Cell projection', async context => {
  const { service, trace } = await setup(context);
  const receipt = await service.write(newCell, verify);
  assert.equal(receipt.kind, 'cell-add');
  assert.equal(receipt.cell?.id, 'second');
  assert.equal(receipt.cell?.server, 'https://hub-2.example.test/');
  assert.equal(receipt.cell?.state, 'serving');
  assert.equal(receipt.cell?.heartbeat, 'ok');
  assert.equal(receipt.cell?.machineId, 'fixture-new-id');
  assert.deepEqual(receipt.cell?.workspaces, []);
  assert.equal(receipt.cell?.executionDisabled, true);
  const calls = await trace();
  assert.deepEqual(calls, [
    ['--json', 'cell', 'list'],
    ['--json', 'cell', 'add', 'second', '--server', 'https://hub-2.example.test'],
    ['--json', 'cell', 'list'],
  ]);
  assert.doesNotMatch(JSON.stringify([receipt, calls, await service.read(verify)]), /fixture-add-key|apiKey|api_key/);
  await assert.rejects(service.write(newCell, verify), /已在注册表中/);
  await assert.rejects(service.write({ ...newCell, id: 'third' }, verify), /已在注册表中/);
});

test('rejects invalid Cell inputs without invoking pf', async context => {
  const { cwd, service } = await setup(context);
  const invalid = [
    ...['', 'default', '../cell', '--profile', 'CAPS', 'a'.repeat(33), 'a\n', 'a\u2028'].map(id => ({ id })),
    ...['', 'file:///etc/passwd', 'https:hub.example.test', 'https://', 'https:///hub.example.test',
      ' https://hub.example.test', 'https://hub.example.test\\', 'https://user@hub.example.test',
      'https://hub.example.test/?', 'https://hub.example.test/#', 'https://hub.example.test/path',
      'https://hub.example.test:0', 'https://hub.example.test:65536', 'https://hub..example.test',
      'http://0177.0.0.1', 'http://127.1', 'http://%31%32%37.0.0.1'].map(server => ({ server })),
    ...['', 'a b', 'k\r\nextra', 'k\0', 'k\u2028', '🌱', 'k'.repeat(513)].map(apiKey => ({ apiKey })),
    { workspace: '/fixture/work' },
  ];
  for (const part of invalid) {
    await assert.rejects(service.write({ ...newCell, ...part }, verify), { status: 400 });
  }
  await assert.rejects(readFile(join(cwd, 'calls.jsonl')), { code: 'ENOENT' });
});

test('refuses before writes when the registry or shared writable configuration is unavailable', async context => {
  const { cwd, configDir, service, trace } = await setup(context);
  for (const flag of ['no-daemon', 'denied', 'other-config']) {
    await writeFile(join(cwd, flag), '1');
    const data = await service.read(verify);
    assert.equal(data.canAddCells, false);
    assert.match(data.issues.cellAdd ?? '', flag === 'other-config' ? /可写的 AIHub 配置目录/ : /Polyforge 服务/);
    await assert.rejects(service.write(newCell, verify), { status: 503, message: data.issues.cellAdd });
    await rm(join(cwd, flag));
  }
  await symlink('nonexistent', join(configDir, 'cli-second.toml'));
  await assert.rejects(service.write(newCell, verify), /配置已存在/);
  await rm(join(configDir, 'cli-second.toml'));
  await assert.rejects(service.write(newCell, () => { throw new Error('revoked'); }), /revoked/);
  assert.ok(!(await trace()).some(argv => argv.includes('add')));
});

for (const scenario of ['write-failed', 'saved-only', 'invalid-key']) {
  test(`reports a failed registration safely (${scenario})`, async context => {
    const { cwd, service, trace } = await setup(context);
    const apiKey = scenario === 'invalid-key' ? 'fixture-invalid-key' : newCell.apiKey;
    await writeFile(join(cwd, scenario), '1');
    await assert.rejects(service.write({ ...newCell, apiKey }, verify), (error: Error & { status?: number }) => {
      assert.equal(error.status, 409);
      assert.match(error.message, scenario === 'write-failed' ? /无法确认 AIHub 配置已写入/ : /已写入，但未能确认已在 AIHub 注册/);
      assert.ok(!error.message.includes(apiKey));
      return true;
    });
    const data = await service.read(verify);
    const cell = data.cells?.find(cell => cell.id === newCell.id);
    assert.equal(cell?.heartbeat, scenario === 'invalid-key' ? 'error' : undefined);
    assert.doesNotMatch(JSON.stringify([data, await trace()]), /fixture-(add|invalid)-key|apiKey|api_key/);
  });
}

const rotate = { kind: 'cell-rotate-key', id: 'default', apiKey: 'fixture-rotated-key' };

test('rotates a Cell token through stdin only and never returns it', async context => {
  const { cwd, service, trace } = await setup(context);
  const receipt = await service.write(rotate, verify);
  assert.deepEqual(receipt, { kind: 'cell-rotate-key', id: 'default', status: 'pending-drain', detail: 'pending: same-identity api_key rotation drains' });
  const calls = await trace();
  assert.deepEqual(calls, [['--json', 'cell', 'rotate-key', 'default']]);
  assert.equal(await readFile(join(cwd, 'rotate-stdin.log'), 'utf8'), 'fixture-rotated-key\n');
  assert.doesNotMatch(JSON.stringify([receipt, calls]), /fixture-rotated-key/);
  for (const [apiKey, status, pattern] of [['fixture-other-user', 409, /another Hub user/], ['fixture-no-daemon', 503, /no daemon answers/]] as const) {
    await assert.rejects(service.write({ ...rotate, apiKey }, verify), (error: Error & { status?: number; extra?: { code?: string } }) => {
      assert.equal(error.status, status);
      assert.match(error.message, pattern);
      assert.equal(error.extra?.code, status === 503 ? 'DAEMON-410' : 'DAEMON-409');
      assert.ok(!error.message.includes(apiKey));
      return true;
    });
  }
  await assert.rejects(service.write(rotate, () => { throw new Error('revoked'); }), /revoked/);
});

test('refuses a token rotation with invalid input before running rotate-key', async context => {
  const { cwd, service } = await setup(context);
  for (const part of [{ id: 'Bad' }, { apiKey: '' }, { apiKey: 'a b' }, { apiKey: 'k'.repeat(513) }, { extra: 1 }]) {
    await assert.rejects(service.write({ ...rotate, ...part }, verify), { status: 400 });
  }
  await assert.rejects(readFile(join(cwd, 'calls.jsonl')), { code: 'ENOENT' });
});

const removal = { kind: 'cell-remove', id: 'second' };

test('removes a Cell through pf cell remove, which deletes its file and leaves it listed as removed', async context => {
  const { cwd, configDir, service, trace } = await setup(context);
  await service.write(newCell, verify);
  const file = join(configDir, 'cli-second.toml');
  await readFile(file);
  assert.deepEqual(await service.write(removal, verify), { kind: 'cell-remove', id: 'second' });
  assert.deepEqual((await trace()).at(-1), ['--json', 'cell', 'remove', 'second']);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.state, 'removed');
  // A revoked login after pf ran is still reported as such.
  await writeFile(join(cwd, 'fake-state.json'), JSON.stringify({ limit: 2, tiers: {}, added: { profile: 'second', file, state: 'serving', workspaces: [] } }));
  await assert.rejects(service.write(removal, () => { throw new Error('revoked'); }), /revoked/);
});

test('refuses to remove the default Cell or a malformed name before pf runs', async context => {
  const { cwd, service } = await setup(context);
  await assert.rejects(service.write({ kind: 'cell-remove', id: 'default' }, verify),
    { status: 400, message: '默认 AIHub 不能移除。' });
  for (const part of [{ id: 'Bad' }, { id: '../x' }, { id: 7 }, { extra: 1 }]) {
    await assert.rejects(service.write({ ...removal, ...part }, verify), { status: 400 });
  }
  await assert.rejects(readFile(join(cwd, 'calls.jsonl')), { code: 'ENOENT' });
});

test('passes pf\'s refusal of a Cell removal on as is', async context => {
  const { cwd, service } = await setup(context);
  await service.write(newCell, verify);
  await writeFile(join(cwd, 'holds-work'), '1');
  await assert.rejects(service.write(removal, verify), (error: Error & { status?: number; extra?: Record<string, unknown> }) => {
    assert.equal(error.status, 409);
    assert.equal(error.message, 'Cell "second" still holds work (job wi_1 (running)) — finish, wrap or cancel it first; nothing was removed');
    assert.deepEqual(error.extra, { source: 'pf', code: 'DAEMON-409' });
    return true;
  });
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.state, 'serving');
  await rm(join(cwd, 'holds-work'));
  await assert.rejects(service.write({ ...removal, id: 'third' }, verify), { status: 409, extra: { source: 'pf', code: 'DAEMON-404' } });
});

test('a Cell add, token rotation or removal, refused or not, tells the workspace index to read the Cells again', async context => {
  const { cwd } = await setup(context);
  const bin = join(cwd, 'fake-pf');
  let changed = 0;
  const service = createSettingsService({ bin, cwd, piBin: bin, onCellsChanged: () => { changed++; } });
  await service.write(rotate, verify);
  assert.equal(changed, 1);
  await assert.rejects(service.write({ ...rotate, apiKey: 'fixture-other-user' }, verify), { status: 409 });
  assert.equal(changed, 2);
  await assert.rejects(service.write(removal, verify), { status: 409 });
  assert.equal(changed, 3);
  // Other settings writes never invalidate the index.
  await assert.rejects(service.write({ kind: 'cell-limit', id: 'default', limit: 'x' }, verify));
  assert.equal(changed, 3);
});

test('reports the station start precondition as issues.station', async context => {
  const { cwd } = await setup(context);
  const bin = join(cwd, 'fake-pf');
  const stationIssue = '需要更新 Mac 应用/主机镜像：fixture';
  const service = createSettingsService({ bin, cwd, piBin: bin, stationIssue });
  assert.equal((await service.read(verify)).issues.station, stationIssue);
});

test('names a managed connection\'s Pi models by the connection, never by its internal provider key', async context => {
  const { cwd } = await setup(context);
  const bin = join(cwd, 'fake-pf');
  const managed = 'polyforge-303e0d39-c89f-47b2-82b9-303985308626';
  await writeFile(join(cwd, 'managed-model'), managed);
  const project = async (names?: Map<string, string>) => {
    const data = await createSettingsService({ bin, cwd, piBin: bin, ...(names && { piConnectionNames: () => names }) }).read(verify);
    return {
      catalog: data.harnessCatalogs?.pi?.map(({ provider, providerName, id }) => ({ provider, providerName, id })),
      option: data.harnessDefaults?.[0]?.modelOptions.find(option => option.value === `${managed} / team-chat`)?.label,
      connection: data.connections?.find(row => row.id === `pi:${managed}`)?.name,
    };
  };
  assert.deepEqual(await project(new Map([[managed, '团队网关']])), {
    catalog: [{ provider: 'fixture', providerName: undefined, id: 'swift' }, { provider: 'gateway-fixture', providerName: undefined, id: 'swift' },
      { provider: 'gateway-fixture', providerName: undefined, id: 'looks-like-reasoning' }, { provider: managed, providerName: '团队网关', id: 'team-chat' }],
    option: 'Team Chat · 团队网关', connection: '团队网关',
  });
  // Without the connection's name the key still stays out of sight; Pi's own providers keep their IDs.
  const unnamed = await project();
  assert.equal(unnamed.catalog?.at(-1)?.providerName, '第三方网关');
  assert.equal(unnamed.option, 'Team Chat · 第三方网关');
  assert.equal((await project(new Map())).connection, '第三方网关');
});
