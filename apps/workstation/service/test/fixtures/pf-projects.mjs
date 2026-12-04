#!/usr/bin/env node
// A fake pf for the project route tests: each Cell is an AIHub whose world lives in hub.json beside this script,
// and every call (argv, cwd, leaked environment) is appended to calls.jsonl there. It answers the way pf and AIHub
// do after polyforge#286 (`whoami`, `users search`, self-service `projects create`, display names on member rows,
// LAST_MAINTAINER, `projects patch --repos-json=-` replacing the whole repo list, descriptions included, the way the TS
// pf's parseReposJSON reads its stdin), or, for a hub marked `old`, the way an AIHub before it does (no /api/v1/me,
// admin-only lists and creation, `search` read as a user id). A refusal writes nothing. `faults["<profile>/<verb>"]`
// replaces one verb's answer: `{refuse: code, detail?, exit?}`, `{stderr: text, exit?}`, `{timeout: true}` or
// `{garbage: true}`. A call that hands pf its stdin (`--repos-json=-`) records it as `stdin`.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const here = dirname(process.argv[1]);
const stateFile = join(here, 'hub.json');
const argv = process.argv.slice(2);
const stdin = argv.includes('--repos-json=-') ? readFileSync(0, 'utf8') : undefined;
appendFileSync(join(here, 'calls.jsonl'), `${JSON.stringify({ argv, cwd: process.cwd(), ...(stdin === undefined ? {} : { stdin }),
  leakedEnv: ['PF_PROFILE', 'PF_USER_ID', 'PF_STATION_PASSWORD', 'PF_API_KEY', 'NODE_OPTIONS'].filter(key => process.env[key] !== undefined) })}\n`);
const world = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { cells: [], hubs: {} };
// Atomic: the route runs whoami beside a write (projects.ts), and a reader must never see a truncated hub.json.
const save = () => {
  const temp = `${stateFile}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(world));
  renameSync(temp, stateFile);
};
const out = value => { process.stdout.write(`${JSON.stringify(value)}\n`); process.exit(0); };
const refuse = (code, detail, extra, exit = 1) => {
  process.stderr.write(`${JSON.stringify({ code, detail, ...(extra ? { extra } : {}) })}\n`);
  process.exit(exit);
};
const usage = detail => { process.stderr.write(`pf: ${detail}\n`); process.exit(1); };

let args = argv;
let profile;
if (args[0] === '--profile') { profile = args[1]; args = args.slice(2); }
if (args[0] !== '--json') usage('fixture: --json expected first');
args = args.slice(1);
const [verb, sub, ...rest] = args;
const name = verb === 'projects' && sub === 'members' ? `members-${rest[0]}` : sub && verb !== 'whoami' ? `${verb}-${sub}` : verb;

const fault = world.faults?.[`${profile}/${name}`] ?? world.faults?.[name];
if (fault?.refuse) refuse(fault.refuse, fault.detail ?? fault.refuse, fault.extra, fault.exit ?? 1);
if (fault?.stderr) { process.stderr.write(fault.stderr); process.exit(fault.exit ?? 1); }
if (fault?.timeout) setInterval(() => {}, 1000);
else if (fault?.garbage) { process.stdout.write('{not json'); process.exit(0); }
else if (fault?.wait) {
  // Holds the call until the test creates the named file, then answers normally.
  const timer = setInterval(() => {
    if (!existsSync(join(here, fault.wait))) return;
    clearInterval(timer);
    run();
  }, 10);
} else run();

function flag(list, key) {
  const found = list.find(arg => arg.startsWith(`--${key}=`));
  return found === undefined ? undefined : found.slice(key.length + 3);
}

function run() {
  if (verb === 'cell' && sub === 'list') return out({ dir: '/fixture/config', profiles: world.cells });
  const hub = world.hubs[profile];
  if (!hub) refuse('DAEMON-404', `no Cell named ${profile}`);
  const me = hub.users.find(user => user.id === hub.me);
  const admin = me.role === 'admin';
  const scoped = project => !hub.scope || hub.scope === project.id;
  const memberOf = (project, id = me.id) => project.members.find(member => member.user_id === id);
  const row = member => {
    const user = hub.users.find(candidate => candidate.id === member.user_id);
    return hub.old ? { user_id: member.user_id, role: member.role }
      : { ...member, display_name: user?.display_name ?? '', user_type: user?.user_type ?? 'human' };
  };
  const shown = project => ({ ...project, members: project.members.map(row) });
  const find = key => hub.projects.find(project => project.name === key || project.id === key);
  const readable = project => project && scoped(project) && (admin || memberOf(project));
  const manages = project => admin || memberOf(project)?.role === 'maintainer';

  if (verb === 'whoami') {
    if (hub.old) refuse('HTTP-404', '404 page not found');
    return out({ id: me.id, display_name: me.display_name, user_type: me.user_type, role: me.role,
      ...(hub.scope ? { project_scope: hub.scope } : {}) });
  }
  if (verb === 'users' && sub === 'search') {
    if (rest.length !== 1 || !rest[0].trim()) usage('users search: expected exactly one non-blank search text (quote a name with spaces)');
    if (hub.old) return admin ? refuse('CORE-404', 'user search') : refuse('AUTH-403', 'admin role required');
    if (!admin && !hub.projects.some(project => scoped(project) && memberOf(project)?.role === 'maintainer')) {
      refuse('AUTH-403', 'user search needs an admin or a project maintainer');
    }
    const q = rest[0].trim().toLowerCase();
    const items = hub.users.filter(user => user.user_type === 'human' && user.display_name.toLowerCase().includes(q))
      .sort((a, b) => a.display_name.localeCompare(b.display_name) || a.id.localeCompare(b.id))
      .map(({ id, display_name, user_type }) => ({ id, display_name, user_type }));
    return out({ items: items.slice(0, 20), total: items.length });
  }
  if (verb !== 'projects') usage(`unknown verb ${verb}`);
  if (sub === 'list') {
    if (hub.old && !admin) refuse('AUTH-403', 'admin role required');
    const all = rest.includes('--show-deactivated');
    const items = hub.projects.filter(project => readable(project) && (all || project.status === 'active')).map(shown);
    return out({ items, total: items.length });
  }
  if (sub === 'get') {
    const project = find(rest[0]);
    if (!readable(project)) refuse('CORE-404', `project ${rest[0]} not found`);
    return out(shown(project));
  }
  if (sub === 'create') {
    const projectName = flag(rest, 'name');
    if (!projectName) usage('projects create: --name is required');
    if (me.user_type === 'machine' || (hub.old && !admin) || (hub.scope && !admin)) refuse('AUTH-403', 'creating a project needs a human user with an unscoped key');
    if (!/^[a-z0-9][a-z0-9-_]{0,39}$/.test(projectName)) refuse('CORE-400', `invalid project name ${projectName}`);
    if (hub.projects.some(project => project.name === projectName)) refuse('CORE-409', `project ${projectName} already exists`);
    const project = { id: `prj_${projectName}`, name: projectName, description: flag(rest, 'description') ?? '', status: 'active', repos: [],
      members: hub.old ? [] : [{ user_id: me.id, role: 'maintainer' }], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };
    hub.projects.push(project);
    save();
    return out(shown(project));
  }
  if (sub === 'patch') {
    const [key, ...flags] = rest;
    const project = find(key);
    if (!project) refuse('CORE-404', `project ${key} not found`);
    if (!scoped(project) || !manages(project)) refuse('AUTH-403', 'project patch requires admin or project maintainer');
    if (flags.some(arg => arg.startsWith('--repos=') || arg === '--repos')) usage('projects patch: fixture: only --repos-json=- is faked');
    const spelled = flag(flags, 'repos-json');
    if (spelled !== undefined) {
      // packages/pf-cli/src/verbs/admin/repos.ts parseReposJSON: name and url trimmed and non-blank, a description kept as
      // written ("" none), any other key refused.
      let doc;
      try { doc = JSON.parse(spelled === '-' ? stdin : spelled); } catch (error) { usage(`projects patch: --repos-json is not valid JSON: ${error.message}`); }
      if (!Array.isArray(doc)) usage('projects patch: --repos-json must be a JSON array of {"name","url","description"} objects');
      project.repos = doc.map((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) usage(`projects patch: --repos-json entry ${index + 1}: want an object`);
        const unknown = Object.keys(entry).find(key => !['name', 'url', 'description'].includes(key));
        if (unknown) usage(`projects patch: --repos-json entry ${index + 1}: unknown key "${unknown}" (want name, url, description)`);
        const repo = typeof entry.name === 'string' ? entry.name.trim() : '';
        const url = typeof entry.url === 'string' ? entry.url.trim() : '';
        if (!repo || !url) usage(`projects patch: --repos-json entry ${index + 1}: name and url are required (non-blank strings)`);
        if (entry.description !== undefined && typeof entry.description !== 'string') usage(`projects patch: --repos-json entry ${index + 1}: description must be a string`);
        return { name: repo, url, ...(entry.description ? { description: entry.description } : {}) };
      });
    }
    save();
    return out(shown(project));
  }
  if (sub === 'members') {
    const [action, key, ...flags] = rest;
    const project = find(key);
    if (!readable(project)) refuse('CORE-404', `project ${key} not found`);
    if (!manages(project)) refuse('AUTH-403', 'managing members needs the project maintainer role or admin');
    const user = flag(flags, 'user');
    const role = flag(flags, 'role');
    const next = structuredClone(project.members);
    if (action === 'add' || action === 'set-role') {
      if (action === 'set-role' && !memberOf(project, user)) {
        usage(`projects members set-role: ${user} is not a member of ${project.name} (add them with \`pf projects members add\`)`);
      }
      if (!hub.users.some(candidate => candidate.id === user)) refuse('CORE-404', `user ${user} not found`);
      const existing = next.find(member => member.user_id === user);
      if (existing) existing.role = role;
      else next.push({ user_id: user, role });
    } else if (action === 'remove') {
      if (!hub.users.some(candidate => candidate.id === user)) refuse('CORE-404', `user ${user} not found`);
      next.splice(0, next.length, ...next.filter(member => member.user_id !== user));
    } else usage(`projects members: unknown action ${action}`);
    const maintainers = list => list.filter(member => member.role === 'maintainer').length;
    if (!hub.old && maintainers(project.members) > 0 && maintainers(next) === 0) {
      refuse('CORE-409', `project "${project.name}" would be left without a maintainer: make another member maintainer first`,
        { reason: 'LAST_MAINTAINER' });
    }
    project.members = next;
    save();
    return out(shown(project));
  }
  usage(`projects: unknown action ${sub}`);
}
