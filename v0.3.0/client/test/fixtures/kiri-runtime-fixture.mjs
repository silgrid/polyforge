import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const kiriEndpoint = `unix://${join(homedir(), '.kiri/run/docker.sock')}`;
export const credentialName = 'kiri-workstation-secret';
export const runtimeArchive = 'Kiri-0.3.0-arm64.tar.gz';
export const sessionCookie = token => `pi_web_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`;

export async function writeRuntimeFixture(scratch, resources) {
  const stage = join(scratch, 'runtime-source');
  const contents = join(stage, 'Kiri.app', 'Contents');
  const bin = join(contents, 'Resources', 'bin');
  await mkdir(bin, { recursive: true });
  await mkdir(join(contents, 'MacOS'));
  await writeFile(join(stage, '._Kiri.app'), 'AppleDouble fixture');
  await writeFile(join(contents, 'MacOS', 'kiri'), '#!/bin/sh\nexit 49\n', { mode: 0o700 });
  await writeFile(join(bin, 'docker'), '#!/bin/sh\nexec "$KIRI_FIXTURE_NODE" "$KIRI_FIXTURE_DOCKER" "$@"\n', { mode: 0o700 });
  const archive = join(resources, runtimeArchive);
  execFileSync('/usr/bin/tar', ['-czf', archive, '-C', stage, '._Kiri.app', 'Kiri.app']);
  const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
  await writeFile(join(resources, 'runtime.json'), JSON.stringify({ version: '0.3.0', archive: runtimeArchive, sha256 }));
}

export const fakeAppleRuntime = `
  const { app, safeStorage } = require('electron');
  const { appendFileSync, readFileSync, statSync, writeFileSync } = require('node:fs');
  const path = require('node:path');
  const assert = require('node:assert/strict');
  const childProcess = require('node:child_process');
  const originalExec = childProcess.execFile;
  childProcess.execFile = (file, args, options, callback) => {
    const runtime = path.join(app.getPath('userData'), 'kiri-runtime');
    assert.notEqual(file, '/usr/bin/open', 'Kiri must start without LaunchServices');
    const record = details => {
      if (process.env.KIRI_FIXTURE_APP_EVENTS) {
        appendFileSync(process.env.KIRI_FIXTURE_APP_EVENTS, JSON.stringify({ file, args, ...details }) + '\\n');
      }
    };
    if (file === '/usr/bin/codesign') {
      const bundle = args.at(-1);
      assert.ok(bundle.startsWith(runtime + path.sep));
      assert.ok(statSync(bundle).isDirectory());
      assert.equal(args[0], '--verify');
      if (args.includes('-R')) assert.match(args[2], /Z44N5GDT9Q/);
      else assert.deepEqual(args.slice(0, -1), ['--verify', '--deep', '--strict']);
      record();
      return originalExec('/bin/true', [], options, callback);
    }
    if (file === path.join(runtime, 'Kiri.app', 'Contents', 'MacOS', 'kiri')) {
      assert.ok(statSync(file).mode & 0o100);
      assert.deepEqual(args, ['engine', 'start']);
      const fixture = JSON.parse(readFileSync(options.env.KIRI_FIXTURE, 'utf8'));
      assert.ok(fixture.overrides.every(key => !(key in options.env)));
      assert.ok(!('PF_STATION_PASSWORD' in options.env));
      const previous = fixture.engineState && readFileSync(fixture.engineState, 'utf8');
      record({ previous });
      if (previous === 'failed') {
        return originalExec('/bin/sh', ['-c', 'echo fixture-engine-diagnostic >&2; exit 1'], options, callback);
      }
      if (fixture.engineState) {
        assert.ok(['absent', 'running', 'stopped'].includes(previous));
        writeFileSync(fixture.engineState, 'running');
      }
      return originalExec('/bin/true', [], options, callback);
    }
    return originalExec(file, args, options, callback);
  };
  childProcess.execFile[require('node:util').promisify.custom] = (file, args, options) => {
    let child;
    const command = new Promise((resolve, reject) => {
      child = childProcess.execFile(file, args, options, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
    });
    return Object.assign(command, { child });
  };
  safeStorage.isAsyncEncryptionAvailable = async () => false;
`;
