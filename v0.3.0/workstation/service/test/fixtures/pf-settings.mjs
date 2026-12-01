#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const args = process.argv.slice(2);
const emit = value => console.log(JSON.stringify(value));
const hash = 'a'.repeat(64);
appendFileSync('calls.jsonl', `${JSON.stringify(args)}\n`);
if (args[0] === '--mode') {
  if (!args.includes('--no-session') || !args.includes('--no-extensions') || !args.includes('--offline')) process.exit(7);
  const model = { id: 'swift', name: 'Fast Model', provider: 'fixture', contextWindow: 16000, input: ['text', 'image'],
    cost: { input: 2.5, output: 4 }, reasoning: true, thinkingLevelMap: { minimal: null, xhigh: 'extra', max: null },
    apiKey: 'fixture-secret', headers: { Authorization: 'fixture-secret' }, baseUrl: 'https://fixture-secret.test' };
  const models = [model, { id: 'swift', name: 'Gateway Model', provider: 'gateway-fixture', reasoning: false, input: ['text'] },
    { id: 'looks-like-reasoning', name: 'Unreported Model', provider: 'gateway-fixture', reasoning: 'true', cost: { input: 'unknown', output: -1 } }];
  // A connection added in 设置 → Harness: Pi lists it under its internal provider key.
  if (existsSync('managed-model')) models.push({ id: 'team-chat', name: 'Team Chat', provider: readFileSync('managed-model', 'utf8').trim() });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, type } = JSON.parse(line);
    if (!['get_state', 'get_available_models'].includes(type)) process.exit(7);
    emit({ id, type: 'response', command: type, success: true,
      data: type === 'get_state' ? { model, thinkingLevel: 'medium' } : { models } });
  }
} else if (args[0] === '--json') {
  const stateFile = 'fake-state.json';
  const current = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { limit: 2, tiers: { strong: ['pi:fixture/swift:high'] } };
  const command = args.slice(1);
  const configDir = join(process.env.XDG_CONFIG_HOME, 'polyforge');
  if (command.join(' ') === 'cell list') {
    if (existsSync('no-daemon') || existsSync('denied')) {
      console.error('fixture-daemon-diagnostic');
      process.exit(1);
    }
    emit({ dir: existsSync('other-config') ? process.cwd() : configDir, profiles: [
      { profile: 'default', file: join(configDir, 'cli.toml'), state: 'serving', valid: true, server: 'https://hub.example.test:443',
        workspaces: ['/fixture/work'], running: 1, pending: 2, machine_id: 'fixture-id', heartbeat: 'ok',
        cell_max_concurrent_jobs: current.limit, max_concurrent: current.limit || 8, api_key: 'fixture-secret' },
      ...(current.added ? [current.added] : []),
    ] });
  } else if (command[0] === 'cell' && command[1] === 'add' && command.length === 5 && command[3] === '--server') {
    const [, , profile, , server] = command;
    const stdin = readFileSync(0, 'utf8');
    if (!['fixture-add-key\n', 'fixture-invalid-key\n'].includes(stdin) ||
        Object.values(process.env).some(value => value.includes(stdin.trim())) || args.some(arg => arg.includes(stdin.trim()))) process.exit(7);
    console.error(`diagnostic ${stdin.trim()}`);
    if (existsSync('write-failed')) process.exit(1);
    const file = join(configDir, `cli-${profile}.toml`);
    writeFileSync(file, '# fixture\n', { mode: 0o600, flag: 'wx' });
    if (existsSync('saved-only')) {
      writeFileSync('no-daemon', '1');
      console.log(`saved; no daemon answers (${stdin.trim()})`);
    } else {
      const invalid = stdin.startsWith('fixture-invalid');
      current.added = { profile, file, server, valid: true, workspaces: [], machine_id: 'fixture-new-id',
        heartbeat: invalid ? `unauthorized: ${stdin.trim()}` : 'ok', state: invalid ? 'degraded' : 'serving',
        execution_disabled: 'no workspace', api_key: stdin.trim() };
      writeFileSync(stateFile, JSON.stringify(current));
      emit({ outcomes: [{ key: `cell ${profile}`, status: 'applied', detail: stdin.trim() }] });
    }
  } else if (command.slice(0, 3).join(' ') === 'config list --host') {
    emit({ file: { sha256: hash, exists: true }, items: Object.entries(current.tiers).map(([name, value]) => ({ key: `step_tiers.${name}`, value, source: 'file' })) });
  } else if (command.slice(0, 4).join(' ') === '--profile default config list') {
    // pf prints a set duration in Go's normalized form (45m -> 45m0s).
    const timeouts = ['step_timeout', 'stall_window'].map(key => current[key] === undefined ? { key, source: 'default' }
      : { key, value: current[key].replace(/^(-?\d+)m$/, '$1m0s'), source: 'file' });
    emit({ file: { path: '/fixture/cli.toml', sha256: hash, exists: true }, items: [{ key: 'cell_max_concurrent_jobs', value: current.limit }, ...timeouts] });
  } else if (command.slice(0, 2).join(' ') === 'workflows --cwd') {
    emit({ daemon_reachable: true, workflows_dir: '/fixture/workflows', workspace: '/fixture/work', bundle_errors: [], bundles: [
      { name: 'develop', source: 'builtin', description: 'Fixture develop lane.', max_rewinds: 3, steps: [{ id: 'build' },
        { id: 'review', gate: true, on_fail: 'build' }, { id: 'sync', model_tier: 'cheap' },
        { id: 'merge', gate: true, on_fail: 'sync', model_tier: 'cheap' }] },
      { name: 'integrate', source: 'builtin', description: 'Fixture integrate lane.', steps: [{ id: 'collect' },
        { id: 'repair', rewind_only: true }, { id: 'review', gate: true, on_fail: 'repair', rewind_only: true },
        { id: 'full-gate', gate: true, on_fail: 'repair' }, { id: 'close' }] },
      { name: 'docs-check', source: 'workspace', steps: [{ id: 'scan', skippable: true }, { id: 'review', effective: {
        docs: { from: 'bundle docs-check step review', models: ['pi:fixture/swift:high'] },
      } }] },
    ] });
  } else if (command.join(' ') === 'workflows validate') {
    emit({ ok: false, contract: 1, lanes: [{ name: 'broken', ok: false, errors: [{ code: 'WFC-110', line: 2, path: 'steps', message: 'fixture-secret' }] }] });
    process.exitCode = 1;
  } else if (command.join(' ') === 'version') {
    emit({ version: 'v0.2.27', capabilities: ['cells-v1', 'cell-rotate-key-v1'], credentials: 'fixture-secret' });
  } else if (command[0] === 'cell' && command[1] === 'rotate-key' && command.length === 3) {
    // polyforge#289: the token arrives on stdin only and is never echoed.
    const token = readFileSync(0, 'utf8').trim();
    if (!token || Object.values(process.env).some(value => value.includes(token)) || args.some(arg => arg.includes(token))) process.exit(7);
    appendFileSync('rotate-stdin.log', `${token}\n`);
    if (token === 'fixture-other-user') {
      console.error(JSON.stringify({ code: 'DAEMON-409', detail: 'verify-key: the new api_key belongs to another Hub user — nothing was changed' }));
      process.exit(1);
    }
    if (token === 'fixture-no-daemon') {
      console.error(JSON.stringify({ code: 'DAEMON-410', detail: 'cell rotate-key: no daemon answers, nothing was written' }));
      process.exit(1);
    }
    console.error('note: no [workspace] mapping is configured');
    emit({ profile: command[2], path: join(configDir, 'cli.toml'), hub_user: 'usr_root', status: 'pending-drain',
      detail: 'pending: same-identity api_key rotation drains', outcomes: [] });
  } else if (command[0] === 'cell' && command[1] === 'remove' && command.length === 3) {
    // pf cell remove: the Host refuses a Cell that holds work; pf then deletes its file and the state dir stays.
    const profile = command[2];
    if (existsSync('holds-work')) {
      console.error(JSON.stringify({ code: 'DAEMON-409', detail: `Cell "${profile}" still holds work (job wi_1 (running)) — finish, wrap or cancel it first; nothing was removed` }));
      process.exit(1);
    }
    if (current.added?.profile !== profile) {
      console.error(JSON.stringify({ code: 'DAEMON-404', detail: `unknown profile "${profile}": no such Cell` }));
      process.exit(1);
    }
    rmSync(current.added.file, { force: true });
    const dataDir = `/fixture/data/cells/${profile}`;
    current.added = { profile, file: current.added.file, state: 'removed', valid: false, reason: `removed (its state dir ${dataDir} is kept)`,
      workspaces: [], data_dir: dataDir };
    writeFileSync(stateFile, JSON.stringify(current));
    emit(current.added);
  } else if (command.join(' ') === 'components check') {
    emit({ current: 'v0.2.27', latest: 'v0.2.27', upgradable: false, channelRepo: 'silgrid/polyforge' });
  } else if (command.join(' ') === 'components status') {
    emit({ current: 'v0.2.27', previous: 'v0.2.26', status: { error: 'fixture-secret' } });
  } else if (command[0] === 'config' && command[1] === 'set' && command[2].startsWith('step_tiers.') &&
      command.slice(-3).join(' ') === `--host --expect-hash ${hash}`) {
    if (existsSync('write-failed')) process.exit(8);
    current.tiers[command[2].slice('step_tiers.'.length)] = JSON.parse(command[3]);
    writeFileSync(stateFile, JSON.stringify(current));
    emit({ outcomes: [{ key: '[step_tiers]', status: existsSync('pending') ? 'not-running' : 'applied' }] });
  } else if (command.slice(0, 3).join(' ') === '--profile default config' && ['set', 'unset'].includes(command[3]) &&
      command[4] === 'cell_max_concurrent_jobs' && command.slice(-2).join(' ') === `--expect-hash ${hash}`) {
    current.limit = command[3] === 'unset' ? 0 : Number(command[5]);
    writeFileSync(stateFile, JSON.stringify(current));
    emit({ outcomes: [{ key: 'cell_max_concurrent_jobs', status: 'applied' }] });
  } else if (command.slice(0, 3).join(' ') === '--profile default config' && ['set', 'unset'].includes(command[3]) &&
      ['step_timeout', 'stall_window'].includes(command[4]) && command.slice(-2).join(' ') === `--expect-hash ${hash}`) {
    if (existsSync('write-failed')) process.exit(8);
    if (command[3] === 'unset') delete current[command[4]];
    else current[command[4]] = command[5];
    writeFileSync(stateFile, JSON.stringify(current));
    emit({ outcomes: [{ key: command[4], status: 'applied' }] });
  } else process.exit(7);
} else process.exit(7);
