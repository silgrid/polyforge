// carries: apps/workstation/migrate-v02/export-v02.mjs, apps/workstation/migrate-v02/import-v02.mjs, apps/workstation/migrate-v02/manifest.schema.json
// The harness's local memory and user-level rules (owner 12-04): the workspace's Claude auto-memory directory
// (~/.claude/projects/<enc>/memory/), the user rules ~/.claude/AGENTS.md, ~/.claude/CLAUDE.md, ~/.pi/agent/{AGENTS.override,AGENTS,CLAUDE}.md and the
// user's own skills (~/.claude/skills/*, ~/.pi/agent/skills/*) — offered item by item like scratch, from all three
// sources, on synthetic machines only; then placed by import-v02.mjs into the new host's harness home (memory under the
// NEW workspace's encoded project directory), conflicts kept with a .v02 copy, links never written through, and undone.
// Run inside a network namespace: unshare -n sh -c 'ip link set lo up && exec node --test …'.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA, SENTINEL, bareFlags, hostFlags, locationFlags, makeBareMetal, makeV03Host, makeWorkstation, readPackage, runExport, schemaErrors,
} from './export-helpers.mjs';
import { fakeHost } from './import-helpers.mjs';
import { importScene, kit, runImport } from './roundtrip-helpers.mjs';
import { BUNDLE_SKILLS, claudeProjectDir as exportEncoding, scriptSha256 } from '../export-v02.mjs';
import { claudeProjectDir as importEncoding } from '../import-v02.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const OWN_SHA = scriptSha256();
const roots = [];
function tempRoot(tag) {
  const dir = mkdtempSync(join(tmpdir(), `pf-harness-${tag}-`));
  roots.push(dir);
  return dir;
}
after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

function put(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  if (mode) chmodSync(path, mode);
}

const ALL = ['claude/AGENTS.md', 'claude/CLAUDE.md', 'claude/memory', 'claude/skills/mine', 'pi/AGENTS.md', 'pi/skills/shared'];

/**
 * The harness items of one machine: the workspace's Claude memory, the three rules files (CLAUDE.md a link to AGENTS.md
 * beside it), a skill of the user's (with a .env that stays out), Pi's link to it (inside a skills root: followed), and
 * what is never offered: a Bundle skill's name (a copy or a Bundle link), a link out of the skills roots, a link to the
 * harness home itself, a loose file. settings.json carries the sentinel (credentials() writes it too).
 */
function harness(f, { ws = f.ws, bundle = 'copy' } = {}) {
  const claude = join(f.home, '.claude');
  const pi = join(f.home, '.pi', 'agent');
  const memory = join(claude, 'projects', exportEncoding(ws), 'memory');
  put(join(memory, 'MEMORY.md'), '- [note](note.md)\n');
  put(join(memory, 'note.md'), 'HARNESS-NOTE\n');
  put(join(claude, 'AGENTS.md'), '# user rules\n');
  symlinkSync('AGENTS.md', join(claude, 'CLAUDE.md'));
  put(join(pi, 'AGENTS.md'), '# pi rules\n');
  put(join(claude, 'settings.json'), `${SENTINEL}-settings\n`);
  put(join(claude, 'skills', 'mine', 'SKILL.md'), '---\nname: mine\n---\n');
  put(join(claude, 'skills', 'mine', 'scripts', 'run.sh'), '#!/bin/sh\necho mine\n', 0o755);
  put(join(claude, 'skills', 'mine', '.env'), `${SENTINEL}-skill-env\n`);
  mkdirSync(join(pi, 'skills'), { recursive: true });
  symlinkSync(join(claude, 'skills', 'mine'), join(pi, 'skills', 'shared'));
  if (bundle === 'copy') {
    put(join(claude, 'skills', 'polyforge', 'SKILL.md'), 'an old routing skill copy\n');
    put(join(claude, 'skills', 'output-format', 'SKILL.md'), 'an old output-format copy\n');
  } else {
    put(join(f.root, 'release', 'station', 'skills', 'polyforge', 'SKILL.md'), 'the Bundle routing skill\n');
    symlinkSync(join(f.root, 'release', 'station', 'skills', 'polyforge'), join(claude, 'skills', 'polyforge'));
    put(join(f.root, 'release', 'station', 'skills', 'output-format', 'SKILL.md'), 'the Bundle output-format skill\n');
    symlinkSync(join(f.root, 'release', 'station', 'skills', 'output-format'), join(pi, 'skills', 'output-format'));
  }
  put(join(f.root, 'elsewhere', 'skill', 'SKILL.md'), 'outside\n');
  symlinkSync(join(f.root, 'elsewhere', 'skill'), join(pi, 'skills', 'linked-out'));
  symlinkSync(claude, join(claude, 'skills', 'home-link'));
  put(join(claude, 'skills', 'loose.md'), 'a file, not a skill\n');
  return { claude, pi, memory };
}

const ids = probe => probe.json.harness.map(h => h.id).sort();

describe('export: harness memory, rules and skills, item by item', () => {
  it('bare-metal: probe offers the workspace memory, the rules and the user\'s skills; never settings, Bundle skills or links out', () => {
    const f = makeBareMetal(tempRoot('bare'));
    const h = harness(f);
    const probe = runExport(f, ['probe', ...bareFlags(f)], { cwd: f.ws });
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.deepEqual(ids(probe), ALL);
    const byId = Object.fromEntries(probe.json.harness.map(x => [x.id, x]));
    assert.deepEqual([byId['claude/memory'].kind, byId['claude/memory'].files], ['memory', 2]);
    assert.deepEqual([byId['claude/CLAUDE.md'].kind, byId['claude/CLAUDE.md'].files], ['rules', 1]);
    assert.deepEqual([byId['claude/skills/mine'].kind, byId['claude/skills/mine'].files], ['skill', 2]);
    assert.equal(byId['pi/skills/shared'].files, 2);
    const ex = probe.json.excluded.examples;
    assert.ok(ex['bundle-skill'].includes(join(h.claude, 'skills', 'polyforge')));
    assert.ok(ex['bundle-skill'].includes(join(h.claude, 'skills', 'output-format')));
    assert.ok(ex['skill-link'].includes(join(h.pi, 'skills', 'linked-out')) && ex['skill-link'].includes(join(h.claude, 'skills', 'home-link')));
    assert.ok(ex['not-a-skill'].includes(join(h.claude, 'skills', 'loose.md')));
    assert.ok(!(ex['not-a-session'] ?? []).includes(h.memory), 'the offered memory is not also listed as excluded');
    assert.ok(!probe.stdout.includes(SENTINEL));
  });

  it('bare-metal: build needs --harness (ids from probe or none) and packs only the chosen items, with their own entry kinds', () => {
    const f = makeBareMetal(tempRoot('bare-build'));
    harness(f);
    const base = ['build', '--expect-sha', OWN_SHA, '--categories', 'files', '--scratch', 'none', '--out', join(f.root, 'out'), ...bareFlags(f)];
    for (const [extra, code, exit] of [[[], 'harness-unchosen', 3], [['--harness', 'claude/nope'], 'harness-unknown', 3], [['--harness', 'none,claude/memory'], 'usage', 2]]) {
      const r = runExport(f, [...base, ...extra], { cwd: f.ws });
      assert.equal(r.status, exit, r.stdout);
      assert.equal(r.json.error.code, code);
    }
    const r = runExport(f, [...base, '--harness', 'claude/memory,claude/AGENTS.md,pi/skills/shared'], { cwd: f.ws });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const pkg = readPackage(r.json.package);
    const manifest = JSON.parse(pkg.members[0].data);
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
    assert.deepEqual(manifest.harness, { offered: ALL, selected: ['claude/memory', 'claude/AGENTS.md', 'pi/skills/shared'] });
    const harnessEntries = manifest.entries.filter(e => e.path.startsWith('harness/')).map(e => [e.path, e.kind]);
    assert.deepEqual(harnessEntries.sort(), [
      ['harness/claude/AGENTS.md', 'harness-rules'],
      ['harness/claude/memory/MEMORY.md', 'harness-memory'],
      ['harness/claude/memory/note.md', 'harness-memory'],
      ['harness/pi/skills/shared/SKILL.md', 'harness-skill'],
      ['harness/pi/skills/shared/scripts/run.sh', 'harness-skill'],
    ]);
    assert.equal(pkg.members.find(m => m.path === 'harness/pi/skills/shared/scripts/run.sh').mode, 0o755);
    assert.ok(!pkg.tar.toString('latin1').includes(SENTINEL), 'no settings.json, no skill .env');
    assert.ok(!pkg.members.some(m => m.path.startsWith('harness/') && /CLAUDE\.md|polyforge|output-format|linked-out|home-link/.test(m.path)));
    assert.equal(r.json.counts.harness, 3);
  });

  it('v0.3 host: the station HOME\'s harness; the Bundle\'s skill links are never offered', () => {
    const f = makeV03Host(tempRoot('v03'));
    const h = harness(f, { bundle: 'link' });
    const probe = runExport(f, ['probe', ...hostFlags(f)], { env: { PF_STATION_STATE: f.state }, cwd: f.ws });
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.deepEqual(ids(probe), ALL);
    assert.ok(probe.json.excluded.examples['bundle-skill'].includes(join(h.claude, 'skills', 'polyforge')));
    assert.ok(probe.json.excluded.examples['bundle-skill'].includes(join(h.pi, 'skills', 'output-format')));
  });

  it('v0.2.4 workstation: the same items; the export tool\'s own skill (export-v02) stays out', () => {
    const f = makeWorkstation(tempRoot('v02'), 'external');
    harness(f);
    put(join(f.home, '.pi', 'agent', 'skills', 'export-v02', 'SKILL.md'), 'the export kit\n');
    const probe = runExport(f, ['probe', ...locationFlags(f)]);
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.deepEqual(ids(probe), ALL);
    assert.ok(probe.json.excluded.examples['bundle-skill'].includes(join(f.home, '.pi', 'agent', 'skills', 'export-v02')));
  });
});

describe('import: harness items into the new host\'s harness home', () => {
  it('places memory under the new workspace\'s project dir, keeps a conflict with a .v02 copy, never writes through a link; undo restores', async t => {
    const f = makeBareMetal(tempRoot('rt'));
    harness(f);
    const built = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'files', '--scratch', 'none', '--harness', ALL.join(','),
      '--out', join(f.root, 'out'), ...bareFlags(f)], { cwd: f.ws });
    assert.equal(built.status, 0, built.stdout + built.stderr);
    const script = kit();
    const s = importScene(built.json.package);
    const home = s.home;
    // the new host before the import: its own AGENTS.md (differs), Pi rules identical, a Bundle link where the Pi skill would go
    put(join(home, '.claude', 'AGENTS.md'), '# host rules\n');
    put(join(home, '.pi', 'agent', 'AGENTS.md'), '# pi rules\n');
    put(join(s.root, 'release', 'station', 'skills', 'shared', 'SKILL.md'), 'the Bundle copy\n');
    mkdirSync(join(home, '.pi', 'agent', 'skills'), { recursive: true });
    symlinkSync(join(s.root, 'release', 'station', 'skills', 'shared'), join(home, '.pi', 'agent', 'skills', 'shared'));
    const project = join(home, '.claude', 'projects', importEncoding(s.ws));

    const preview = await runImport(script, s, 'inspect');
    assert.equal(preview.code, 0, JSON.stringify(preview.out));
    const status = Object.fromEntries(preview.out.harness.map(x => [x.item, x.status]));
    assert.deepEqual(status, {
      'harness/claude/AGENTS.md': 'v02', 'harness/claude/CLAUDE.md': 'new',
      'harness/claude/memory/MEMORY.md': 'new', 'harness/claude/memory/note.md': 'new',
      'harness/claude/skills/mine/SKILL.md': 'new', 'harness/claude/skills/mine/scripts/run.sh': 'new',
      'harness/pi/AGENTS.md': 'same', 'harness/pi/skills/shared/SKILL.md': 'blocked', 'harness/pi/skills/shared/scripts/run.sh': 'blocked',
    });
    assert.equal(preview.out.harness.find(x => x.item === 'harness/claude/memory/note.md').target, `~/.claude/projects/${importEncoding(s.ws)}/memory/note.md`);
    assert.equal(existsSync(project), false, 'inspect writes nothing');

    await fakeHost(t, s);
    const applied = await runImport(script, s, 'apply');
    assert.equal(applied.code, 0, JSON.stringify(applied.out));
    assert.deepEqual(applied.out.report.harness, { written: 5, same: 1, v02: 1, blocked: ['harness/pi/skills/shared/SKILL.md', 'harness/pi/skills/shared/scripts/run.sh'] });
    assert.equal(readFileSync(join(project, 'memory', 'note.md'), 'utf8'), 'HARNESS-NOTE\n');
    assert.equal(existsSync(join(home, '.claude', 'projects', exportEncoding(f.ws))), false, 'not under the old workspace\'s name');
    assert.equal(readFileSync(join(home, '.claude', 'AGENTS.md'), 'utf8'), '# host rules\n', 'the existing rules are kept');
    assert.equal(readFileSync(join(home, '.claude', 'AGENTS.md.v02'), 'utf8'), '# user rules\n');
    assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), '# user rules\n');
    assert.ok(statSync(join(home, '.claude', 'skills', 'mine', 'scripts', 'run.sh')).mode & 0o100);
    assert.equal(readlinkSync(join(home, '.pi', 'agent', 'skills', 'shared')), join(s.root, 'release', 'station', 'skills', 'shared'));
    assert.equal(existsSync(join(s.root, 'release', 'station', 'skills', 'shared', 'scripts')), false, 'nothing written through the link');
    assert.equal(readFileSync(join(s.out, 'harness', 'pi', 'skills', 'shared', 'SKILL.md'), 'utf8'), '---\nname: mine\n---\n', 'a blocked item stays a reference copy');

    // a placed file changed afterwards is kept by undo; everything else this import placed goes, what was there stays
    put(join(home, '.claude', 'skills', 'mine', 'SKILL.md'), '---\nname: mine\n---\nedited on the host\n');
    const undone = await runImport(script, s, 'undo');
    assert.equal(undone.code, 0, JSON.stringify(undone.out));
    assert.equal(existsSync(project), false, 'the memory and the directories it made are gone');
    assert.equal(existsSync(join(home, '.claude', 'AGENTS.md.v02')), false);
    assert.equal(existsSync(join(home, '.claude', 'CLAUDE.md')), false);
    assert.equal(readFileSync(join(home, '.claude', 'AGENTS.md'), 'utf8'), '# host rules\n');
    assert.equal(readFileSync(join(home, '.pi', 'agent', 'AGENTS.md'), 'utf8'), '# pi rules\n');
    assert.equal(existsSync(join(home, '.claude', 'skills', 'mine', 'scripts')), false);
    assert.ok(readFileSync(join(home, '.claude', 'skills', 'mine', 'SKILL.md'), 'utf8').includes('edited on the host'));
    assert.ok(undone.out.kept.some(k => k.kind === 'harness' && k.target === '.claude/skills/mine/SKILL.md'), JSON.stringify(undone.out.kept));
    assert.ok(lstatSync(join(home, '.pi', 'agent', 'skills', 'shared')).isSymbolicLink());
  });
});

describe('Pi\'s instruction files: every one Pi reads, kept together on import', () => {
  // Pi reads the first of these in ~/.pi/agent that is a file; an override placed beside a host's own AGENTS.md would win.
  const PI_RULES = { 'AGENTS.override.md': '# pi override\n', 'AGENTS.md': '# pi rules\n', 'CLAUDE.md': '# pi claude rules\n' };
  const PI_IDS = Object.keys(PI_RULES).map(name => `pi/${name}`).sort();
  function piMachine(tag) {
    const f = makeBareMetal(tempRoot(tag));
    for (const [name, text] of Object.entries(PI_RULES)) put(join(f.home, '.pi', 'agent', name), text);
    const built = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'files', '--scratch', 'none', '--harness', PI_IDS.join(','),
      '--out', join(f.root, 'out'), ...bareFlags(f)], { cwd: f.ws });
    assert.equal(built.status, 0, built.stdout + built.stderr);
    return { f, built };
  }

  it('export offers and packs AGENTS.override.md and CLAUDE.md beside AGENTS.md', () => {
    const { f, built } = piMachine('pi-export');
    const probe = runExport(f, ['probe', ...bareFlags(f)], { cwd: f.ws });
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.deepEqual(ids(probe).filter(id => id.startsWith('pi/')), PI_IDS);
    const pkg = readPackage(built.json.package);
    const manifest = JSON.parse(pkg.members[0].data);
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
    assert.deepEqual(manifest.entries.filter(e => e.path.startsWith('harness/')).map(e => [e.path, e.kind]).sort(),
      PI_IDS.map(id => [`harness/${id}`, 'harness-rules']));
    for (const id of PI_IDS) assert.equal(pkg.members.find(m => m.path === `harness/${id}`).data.toString(), PI_RULES[id.slice('pi/'.length)]);
  });

  it('a host with no Pi instructions gets all of them as they were; undo takes them away', async t => {
    const { built } = piMachine('pi-empty');
    const script = kit();
    const s = importScene(built.json.package);
    const pi = join(s.home, '.pi', 'agent');
    const preview = await runImport(script, s, 'inspect');
    assert.equal(preview.code, 0, JSON.stringify(preview.out));
    assert.deepEqual(Object.fromEntries(preview.out.harness.map(x => [x.item, [x.status, x.target]])), Object.fromEntries(PI_IDS.map(id =>
      [`harness/${id}`, ['new', `~/.pi/agent/${id.slice('pi/'.length)}`]])));
    await fakeHost(t, s);
    const applied = await runImport(script, s, 'apply');
    assert.equal(applied.code, 0, JSON.stringify(applied.out));
    assert.deepEqual(applied.out.report.harness, { written: 3, same: 0, v02: 0, blocked: [] });
    for (const [name, text] of Object.entries(PI_RULES)) assert.equal(readFileSync(join(pi, name), 'utf8'), text);
    const undone = await runImport(script, s, 'undo');
    assert.equal(undone.code, 0, JSON.stringify(undone.out));
    for (const name of Object.keys(PI_RULES)) assert.equal(existsSync(join(pi, name)), false, name);
  });

  it('a host with Pi instructions of its own keeps reading them: every imported one lands as .v02', async t => {
    const { built } = piMachine('pi-own');
    const script = kit();
    const s = importScene(built.json.package);
    const pi = join(s.home, '.pi', 'agent');
    put(join(pi, 'AGENTS.md'), '# host pi rules\n');
    const preview = await runImport(script, s, 'inspect');
    assert.equal(preview.code, 0, JSON.stringify(preview.out));
    assert.deepEqual(Object.fromEntries(preview.out.harness.map(x => [x.item, x.status])), Object.fromEntries(PI_IDS.map(id => [`harness/${id}`, 'v02'])));
    await fakeHost(t, s);
    const applied = await runImport(script, s, 'apply');
    assert.equal(applied.code, 0, JSON.stringify(applied.out));
    assert.deepEqual(applied.out.report.harness, { written: 0, same: 0, v02: 3, blocked: [] });
    assert.equal(existsSync(join(pi, 'AGENTS.override.md')), false, 'nothing Pi would read before the host\'s own file');
    assert.equal(existsSync(join(pi, 'CLAUDE.md')), false);
    assert.equal(readFileSync(join(pi, 'AGENTS.md'), 'utf8'), '# host pi rules\n');
    for (const [name, text] of Object.entries(PI_RULES)) assert.equal(readFileSync(join(pi, `${name}.v02`), 'utf8'), text);
    const undone = await runImport(script, s, 'undo');
    assert.equal(undone.code, 0, JSON.stringify(undone.out));
    for (const name of Object.keys(PI_RULES)) assert.equal(existsSync(join(pi, `${name}.v02`)), false, name);
    assert.equal(readFileSync(join(pi, 'AGENTS.md'), 'utf8'), '# host pi rules\n');
  });

  it('a host whose Pi instructions are the same file the package carries is not a host of its own: the rest is placed', async () => {
    const { built } = piMachine('pi-same');
    const s = importScene(built.json.package);
    put(join(s.home, '.pi', 'agent', 'AGENTS.md'), PI_RULES['AGENTS.md']);
    const preview = await runImport(kit(), s, 'inspect');
    assert.equal(preview.code, 0, JSON.stringify(preview.out));
    assert.deepEqual(Object.fromEntries(preview.out.harness.map(x => [x.item, x.status])),
      { 'harness/pi/AGENTS.md': 'same', 'harness/pi/AGENTS.override.md': 'new', 'harness/pi/CLAUDE.md': 'new' });
  });
});

describe('one encoding and one Bundle skill list across the tree', () => {
  it('both scripts encode a Claude project directory exactly as the host\'s session import does', async () => {
    const { claudeProjectDir: host } = await import(join(here, '..', '..', 'service', 'import-v02-sessions.ts'));
    for (const cwd of ['/workspace', '/root/code/my-ws', '/a/b.c d_e', `/${'x'.repeat(230)}`, '/中文/路径', '/home/u/.hidden/ws']) {
      assert.equal(exportEncoding(cwd), host(cwd), cwd);
      assert.equal(importEncoding(cwd), host(cwd), cwd);
    }
  });

  it('the skill names the export never carries are the ones the station links from its Bundle', () => {
    const source = readFileSync(join(here, '..', '..', 'service', 'session-skills.ts'), 'utf8');
    const listed = /const bundledSkills = \[([^\]]*)\]/.exec(source)[1].match(/'([^']+)'/g).map(s => s.slice(1, -1).split('/').pop());
    assert.deepEqual([...BUNDLE_SKILLS].sort(), listed.sort());
  });
});
