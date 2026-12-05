#!/usr/bin/env node
// A fake pf for the workspace registry tests. It keeps its world in pf-state.json beside itself and records every
// call (argv, cwd, stdin) in calls.jsonl there, so tests assert exact sequences. The station passes it only the pf
// environment allowlist, which is why the state is found through the script's own path.
// Like pf, it judges a config write by the whole file it would leave: a [memory_policy."<path>".<entry>] table needs
// its path mapped and its entry to be `default` or a project of that path, and a project maps to one [workspace]
// section per Cell. A Cell may be left with no section (unbound). A refusal writes nothing.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

const here = dirname(process.argv[1]);
const stateFile = join(here, 'pf-state.json');
const args = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
appendFileSync(join(here, 'calls.jsonl'), `${JSON.stringify({ argv: args, cwd: process.cwd(), stdin })}\n`);
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
state.cells ??= [{ profile: 'default', state: 'serving' }];
state.mappings ??= {}; // profile -> { path: "a,b" }
state.policy ??= {}; // profile -> { path: { entry: ["record", "skip"] } }: the lists the Cell's file declares
state.projects ??= ['alpha', 'beta'];
const save = () => writeFileSync(stateFile, JSON.stringify(state));
const emit = value => { process.stdout.write(`${JSON.stringify(value)}\n`); };
const refuse = (code, detail, exit = 1) => {
  process.stderr.write(code ? `${JSON.stringify({ code, detail })}\n` : `pf: ${detail}\n`);
  process.exit(exit);
};
const fileOf = profile => `/fixture/cli-${profile}.toml`;
const hashOf = profile => createHash('sha256')
  .update(JSON.stringify([state.mappings[profile] ?? {}, state.policy[profile] ?? {}])).digest('hex');
const projectsOf = value => value.split(',').map(name => name.trim()).filter(Boolean);
const builtin = { record: ['fixture record'], skip: ['fixture skip'] };

/**
 * pf's whole-file judgement of a write (config_tables.go, config_validate.go); `section` the [workspace] section the
 * write sets, for pf's project-taken text (verbs_config.go projectTakenError).
 */
function validate(profile, mappings, policy, section) {
  const mapped = Object.keys(mappings);
  for (const path of mapped) {
    for (const project of projectsOf(mappings[path])) {
      const other = mapped.find(at => at !== path && projectsOf(mappings[at]).includes(project));
      if (!other) continue;
      const [taken, here] = other === section ? [path, other] : [other, path];
      refuse(undefined, `config ${fileOf(profile)}: project "${project}" is already mapped to workspace ${taken} in this Cell — a project maps to one workspace per Cell: unmap it from ${taken} first, then map it to ${here}; nothing was written`);
    }
  }
  for (const [path, entries] of Object.entries(policy)) {
    for (const entry of Object.keys(entries)) {
      const table = `[memory_policy."${path}".${entry}]`;
      if (!mapped.includes(path)) {
        refuse(undefined, `config ${fileOf(profile)}: ${table}: ${path} is not a mapped workspace — map it with a [workspace."${path}"] section first (mapped: ${mapped.join(', ')})`);
      }
      if (entry !== 'default' && !projectsOf(mappings[path]).includes(entry)) {
        refuse(undefined, `config ${fileOf(profile)}: ${table}: entry "${entry}" is neither "default" nor a project of ${path} (it maps: ${projectsOf(mappings[path]).join(', ')})`);
      }
    }
  }
}

function checkHash(rest, profile) {
  const hashAt = rest.indexOf('--expect-hash');
  if (hashAt < 0) refuse(undefined, `fixture: unexpected config edit ${rest.join(' ')}`, 2);
  if (rest[hashAt + 1] !== hashOf(profile)) refuse('CORE-409', `${fileOf(profile)} changed since it was read; re-read it and retry`);
}

const outcome = key => emit({ outcomes: [{ key, class: 'next-claim', status: 'not-running', detail: 'fixture' }] });

let profile;
let rest = args;
if (rest[0] === '--profile') { profile = rest[1]; rest = rest.slice(2); }
if (rest[0] !== '--json') refuse(undefined, 'fixture expects --json after --profile', 2);
rest = rest.slice(1);
const command = rest.join(' ');
const cell = state.cells.find(row => row.profile === (profile ?? 'default'));

if (command === 'cell list') {
  if (state.cellListFails) refuse('DAEMON-410', 'no daemon answers on /fixture/daemon.sock');
  // `execution_disabled`: why pf keeps a Cell's execution plane closed (no model-credential source, …), as pf lists it.
  emit({ dir: '/fixture/config', profiles: state.cells.map(row => ({ profile: row.profile, state: row.state,
    workspaces: Object.keys(state.mappings[row.profile] ?? {}), api_key: 'fixture-secret',
    ...(row.execution_disabled ? { execution_disabled: row.execution_disabled } : {}) })) });
} else if (command === 'config list' && profile) {
  if (!cell) refuse('DAEMON-404', `unknown profile "${profile}"`);
  if (state.configListFails?.includes(profile)) refuse('CORE-500', 'fixture config list failure');
  // `unlisted`: per profile, mapped paths this listing leaves out (a mapping written after the service read the Cell).
  const mappings = Object.fromEntries(Object.entries(state.mappings[profile] ?? {}).filter(([path]) => !state.unlisted?.[profile]?.includes(path)));
  const policy = state.policy[profile] ?? {};
  emit({ file: { path: fileOf(profile), sha256: hashOf(profile), exists: true }, items: [
    { key: 'cell_max_concurrent_jobs', value: 2, source: 'file', class: 'cell' },
    ...Object.entries(mappings).map(([path, value]) => ({ key: `[workspace."${path}"]`, value, source: 'file', section: true, class: 'section' })),
  ], memory_policy: Object.fromEntries(Object.entries(mappings).map(([path, value]) => [path, Object.fromEntries(
    ['default', ...projectsOf(value)].map(entry => {
      const lists = policy[path]?.[entry];
      const fallback = entry === 'default' ? builtin : { record: [], skip: [] };
      return [entry, { record: lists?.includes('record') ? ['declared'] : fallback.record,
        skip: lists?.includes('skip') ? ['declared'] : fallback.skip, declared: lists !== undefined }];
    }))])) });
} else if (rest[0] === 'projects' && rest[1] === 'get' && profile && rest.length === 3) {
  if (!state.projects.includes(rest[2])) refuse('CORE-404', `project ${rest[2]} not found`);
  emit({ id: `prj_${rest[2]}`, name: rest[2], status: 'active', members: [] });
} else if (command === 'projects list' && profile) {
  const mode = state.projectsList ?? 'ok';
  if (mode === 'forbidden') refuse('AUTH-403', 'admin role required');
  if (mode === 'down') refuse('DAEMON-410', 'no daemon answers');
  emit({ items: [
    { id: 'prj_a', name: 'alpha', description: 'the alpha line', status: 'active', members: [{ user_id: 'usr_m', role: 'writer' }] },
    { id: 'prj_b', name: 'beta', description: '', status: 'active', members: [] },
    { id: 'prj_g', name: 'gamma', status: 'deactivated', members: [] },
  ], total: 3 });
} else if (rest[0] === 'config' && rest[1] === 'unset' && profile && /^memory_policy\./.test(rest[2] ?? '')) {
  // config unset memory_policy.<entry>.<record|skip> --workspace <mapped path> --expect-hash <h>
  const parts = rest[2].split('.');
  if (parts.length !== 3 || !parts[1] || (parts[2] !== 'record' && parts[2] !== 'skip')) {
    refuse(undefined, `config: malformed memory_policy key "${rest[2]}" (want memory_policy.<default|project>.record|skip)`);
  }
  const at = rest.indexOf('--workspace');
  const path = at < 0 ? undefined : rest[at + 1];
  const mappings = state.mappings[profile] ?? {};
  if (!path || !Object.hasOwn(mappings, path)) refuse(undefined, `config set ${rest[2]}: ${path} is not a mapped [workspace] in cli.toml`);
  checkHash(rest, profile);
  const policy = structuredClone(state.policy[profile] ?? {});
  const lists = policy[path]?.[parts[1]]?.filter(list => list !== parts[2]);
  if (lists?.length) policy[path][parts[1]] = lists;
  else if (lists) {
    delete policy[path][parts[1]];
    if (!Object.keys(policy[path]).length) delete policy[path];
  }
  validate(profile, mappings, policy);
  state.policy[profile] = policy;
  save();
  outcome('[memory_policy]');
} else if ((rest[0] === 'config' && (rest[1] === 'set' || rest[1] === 'unset')) && profile) {
  const section = /^\[workspace\."(.+)"\]$/.exec(rest[2])?.[1];
  if (!section) refuse(undefined, `fixture: unexpected config edit ${command}`, 2);
  checkHash(rest, profile);
  // `configSetFails`: true for every Cell, or the profiles whose mapping writes pf refuses.
  if (state.configSetFails === true || state.configSetFails?.includes?.(profile)) refuse('CORE-400', 'nested mapping refused by fixture');
  const mappings = { ...state.mappings[profile] };
  if (rest[1] === 'set') mappings[section] = rest[3].replace(/^projects=/, '');
  else delete mappings[section];
  // `heldWork`: the profiles whose daemon holds work, so it refuses taking a Cell's last mapping (reload.go).
  if (!Object.keys(mappings).length && state.heldWork?.includes(profile)) {
    refuse('DAEMON-409', 'refusing the mapping change: it removes this Cell\'s last workspace while the Cell holds work (job wi_held (running)) — wait for it or cancel it; nothing was applied');
  }
  validate(profile, mappings, state.policy[profile] ?? {}, rest[1] === 'set' ? section : undefined);
  state.mappings[profile] = mappings;
  save();
  outcome('[workspace]');
} else if (command === 'ops status' && profile) {
  // `jobs`: per profile, the daemon's job rows ({work_item_id, slug, status}); pf prints null for none.
  if (state.opsStatusFails?.includes(profile)) refuse('DAEMON-410', 'no daemon answers on /fixture/daemon.sock');
  emit({ machine_id: 'fixture', auto: true, workspaces: Object.keys(state.mappings[profile] ?? {}), shutting_down: false,
    jobs: state.jobs?.[profile] ?? null, queue: { pending: 0, running: 0, max_concurrent: 2 } });
} else if (rest[0] === 'init' && rest.length === 2) {
  const path = rest[1];
  if (state.initFails) refuse('CORE-500', `init: ${path} refused by fixture`);
  if (!existsSync(path)) refuse(undefined, `init: workspace directory ${path} does not exist — create it first`);
  const target = profile ?? 'default';
  const mapped = Object.hasOwn(state.mappings[target] ?? {}, path);
  let memoryPolicy = 'unmapped';
  if (mapped) {
    state.policy[target] ??= {};
    state.policy[target][path] ??= {};
    memoryPolicy = state.policy[target][path].default ? 'unchanged' : 'inserted';
    state.policy[target][path].default ??= ['record', 'skip'];
    save();
  }
  emit({ workspace: path, scratch: 'created', notes_file: 'created', notes_path: 'AGENTS.md', memory_policy: memoryPolicy });
} else {
  refuse(undefined, `unknown command ${JSON.stringify(rest[0])}`, 2);
}
