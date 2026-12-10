// carries: apps/workstation/service/env-declaration.ts
// The repository's environment declaration (.polyforge/environment.json, pf-environment/1) and the old host's snapshot
// an import leaves (environment-snapshot.json, pf-environment-snapshot/1): what each reader accepts, and that anything
// it does not know is refused (fail closed) rather than skipped.
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  environmentFile, environmentFormat, parseDeclaration, parseSnapshot, readDeclaration, readSnapshot, snapshotFormat,
} from '../env-declaration.ts';

const digest = `sha256:${'a'.repeat(64)}`;
const full = {
  format: environmentFormat,
  systemPackages: ['jq', 'openssh-server'],
  images: [
    { ref: 'caddy:2.10.2-alpine', pull: `docker.io/library/caddy@${digest}`, purpose: 'release smoke' },
    { ref: 'lane-sshd:1', build: { context: 'tools/sshd', file: 'tools/sshd/Dockerfile' }, purpose: 'ssh e2e base' },
    { ref: 'old-image:1', carry: true, id: digest, purpose: 'pinned by id' },
  ],
  harnesses: ['pi', 'claude'],
  skills: [{ name: 'my-skill', path: 'skills/my-skill' }],
  piPackages: ['npm:@scope/pi-tool@1.2.3'],
  claudePlugins: [{ name: 'helper', marketplace: 'team-market' }],
  setup: [{ id: 'compose', label: 'Compose plugin', check: 'docker compose version', run: 'echo install' }],
  credentials: [{ name: 'github-ssh', purpose: 'clone and push' }],
};

test('a full declaration reads field for field; an empty one is all empty lists', { timeout: 10_000 }, () => {
  const read = parseDeclaration(full);
  assert.ok('declaration' in read, JSON.stringify(read));
  const { format: _format, ...fields } = full;
  assert.deepEqual(read.declaration, fields);
  const empty = parseDeclaration({ format: environmentFormat });
  assert.ok('declaration' in empty);
  assert.deepEqual(empty.declaration, { systemPackages: [], images: [], harnesses: [], skills: [], piPackages: [],
    claudePlugins: [], setup: [], credentials: [] });
});

test('anything a reader does not know is refused with the field it names', { timeout: 10_000 }, () => {
  const refused = (value: unknown, words: RegExp) => {
    const read = parseDeclaration(value);
    assert.ok('error' in read, `accepted ${JSON.stringify(value)}`);
    assert.match(read.error, words);
  };
  refused([], /不是 JSON 对象/);
  refused({ format: 'pf-environment/2' }, /pf-environment\/2/);
  refused({ ...full, extra: 1 }, /extra/);
  // Developer tools are the owner's own (into ~/.local): a tools section has no reader and refuses the whole file.
  refused({ ...full, tools: { node: '24', go: '1.26' } }, /environment\.json 的 tools 不认识/);
  refused({ ...full, systemPackages: ['Bad Name'] }, /systemPackages\[0\]/);
  refused({ ...full, systemPackages: ['jq', 'jq'] }, /systemPackages\[1\].*重复/);
  refused({ ...full, images: [{ ref: 'caddy', pull: `caddy@${digest}`, purpose: 'x' }] }, /images\[0\]\.ref/);
  refused({ ...full, images: [{ ref: 'caddy:2', pull: 'caddy:latest', purpose: 'x' }] }, /images\[0\]\.pull/);
  refused({ ...full, images: [{ ref: 'caddy:2', purpose: 'x' }] }, /images\[0\].*pull、build、carry/);
  refused({ ...full, images: [{ ref: 'caddy:2', pull: `caddy@${digest}`, carry: true, id: digest, purpose: 'x' }] },
    /images\[0\].*pull、build、carry/);
  refused({ ...full, images: [{ ref: 'old:1', carry: true, purpose: 'x' }] }, /images\[0\]\.id/);
  refused({ ...full, images: [{ ref: 'b:1', build: { context: '../up', file: 'Dockerfile' }, purpose: 'x' }] },
    /images\[0\]\.build\.context/);
  refused({ ...full, images: [{ ref: 'b:1', build: { context: '.', file: '/etc/passwd' }, purpose: 'x' }] },
    /images\[0\]\.build\.file/);
  refused({ ...full, harnesses: ['codex'] }, /harnesses\[0\]/);
  refused({ ...full, skills: [{ name: 'x', path: 'a/../../b' }] }, /skills\[0\]/);
  // The whole repository is no skill: it would be walked on every look and copied into the skills directories.
  refused({ ...full, skills: [{ name: 'x', path: '.' }] }, /skills\[0\]\.path.*子目录/);
  refused({ ...full, skills: [{ name: 'x', path: './.' }] }, /skills\[0\]\.path.*子目录/);
  refused({ ...full, piPackages: ['npm:pi-tool'] }, /piPackages\[0\]/);
  refused({ ...full, piPackages: ['git:github.com/x/y'] }, /piPackages\[0\]/);
  refused({ ...full, setup: [{ id: 'a', label: 'A', check: 'true' }] }, /setup\[0\]/);
  refused({ ...full, setup: [{ id: 'a', label: 'line\nbreak', check: 'true', run: 'true' }] }, /setup\[0\]\.label/);
  refused({ ...full, credentials: [{ name: 'gh', purpose: 'x', secret: 'no' }] }, /credentials\[0\]/);
});

test('readDeclaration: absent is undefined, unreadable JSON is an error, a file is parsed', { timeout: 10_000 }, async t => {
  const repo = await mkdtemp(join(tmpdir(), 'pf-env-decl-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  assert.equal(readDeclaration(repo), undefined);
  await mkdir(join(repo, '.polyforge'));
  await writeFile(join(repo, environmentFile), '{"format":');
  const broken = readDeclaration(repo);
  assert.ok(broken && 'error' in broken && /JSON/.test(broken.error));
  await writeFile(join(repo, environmentFile), JSON.stringify({ format: environmentFormat, systemPackages: ['jq'] }));
  const read = readDeclaration(repo);
  assert.ok(read && 'declaration' in read);
  assert.deepEqual(read.declaration.systemPackages, ['jq']);
});

test('a snapshot reads its known fields, drops malformed entries and the old host\'s toolchains, and refuses another format', { timeout: 10_000 }, async t => {
  const snapshot = {
    format: snapshotFormat, takenAt: '2026-12-06T08:00:00Z',
    tools: { node: ['24.22.2'], go: ['1.26.11', '1.27.4', 7] },
    systemPackages: { jq: '1.7.1-3', 'Bad Name': '1' },
    images: [{ ref: 'caddy:2.10.2-alpine', id: digest, repoDigests: [`docker.io/library/caddy@${digest}`] }, { ref: 3 }],
    harnesses: { pi: '1.5.0', claude: '2.1.400' },
  };
  assert.deepEqual(parseSnapshot(snapshot), {
    takenAt: '2026-12-06T08:00:00Z', systemPackages: { jq: '1.7.1-3' },
    images: [{ ref: 'caddy:2.10.2-alpine', id: digest, repoDigests: [`docker.io/library/caddy@${digest}`] }],
    harnesses: { pi: '1.5.0', claude: '2.1.400' },
  });
  assert.equal(parseSnapshot({ ...snapshot, format: 'pf-environment-snapshot/2' }), undefined);
  assert.equal(parseSnapshot('x'), undefined);
  const dir = await mkdtemp(join(tmpdir(), 'pf-env-snap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(readSnapshot(join(dir, 'none.json')), undefined);
  await writeFile(join(dir, 's.json'), JSON.stringify(snapshot));
  assert.equal(readSnapshot(join(dir, 's.json'))?.harnesses.pi, '1.5.0');
});

test('this repository\'s own declaration reads, its builds name files it keeps, and it names no host of its own', { timeout: 10_000 }, async () => {
  const root = join(import.meta.dirname, '..', '..', '..', '..');
  const read = readDeclaration(root);
  assert.ok(read && 'declaration' in read, read && 'error' in read ? read.error : 'the repository declares no environment');
  for (const image of read.declaration.images) {
    if ('build' in image) await access(join(root, image.build.file));
  }
  // Every download is checked against a pinned sha256 before it is used, and a pinned x86_64 binary says so elsewhere
  // (Gradle's zip is the same on every machine).
  const downloads = read.declaration.setup.filter(step => /\bcurl\b/.test(step.run));
  assert.ok(downloads.length >= 4, JSON.stringify(downloads.map(step => step.id)));
  for (const step of downloads) {
    assert.match(step.run, /echo '[0-9a-f]{64}  '"[^"]+" \| sha256sum -c --quiet && /, step.id);
    if (step.id !== 'android-gradle') assert.match(step.run, /^if \[ "\$\(uname -m\)" != x86_64 \]; then .* exit 1; fi; /, step.id);
  }
  // Credentials by name and purpose only; no address, absolute host path or user name of the machine it was written on.
  const text = await readFile(join(root, environmentFile), 'utf8');
  assert.doesNotMatch(text, /\b\d{1,3}(?:\.\d{1,3}){3}\b|"\/(?:data|root|home|workspace|var\/lib)\//);
});
