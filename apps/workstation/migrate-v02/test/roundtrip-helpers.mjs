// Round-trip helpers for the export tests: a Bundle-like kit (import-v02.mjs beside this tree's export-v02.mjs, so the
// importer accepts this exporter's sha256), a v0.3 workspace with the package uploaded as the host does (MIG-UP §2),
// bound to the export's team AIHub project through the import tests' fake pf, and an async runner (the fake host of
// import-helpers.mjs runs in the test process).
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pfState } from './import-helpers.mjs';
import { TEAM_SERVER, sha } from './export-helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const made = [];
process.on('exit', () => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const temp = tag => { const dir = mkdtempSync(join(tmpdir(), `pf-rt-${tag}-`)); made.push(dir); return dir; };

export function kit() {
  const dir = temp('kit');
  copyFileSync(join(here, '..', 'import-v02.mjs'), join(dir, 'import-v02.mjs'));
  copyFileSync(join(here, '..', 'export-v02.mjs'), join(dir, 'export-v02.mjs'));
  return join(dir, 'import-v02.mjs');
}

/** The scene: <root>/host/team (the workspace, bound to project team on TEAM_SERVER), HOME = <root>. */
export function importScene(packagePath) {
  const root = temp('scene');
  const ws = join(root, 'host', 'team');
  mkdirSync(ws, { recursive: true });
  const bytes = readFileSync(packagePath);
  const sha256 = sha(bytes);
  const dir = `v02-import/${sha256.slice(0, 8)}`;
  const name = basename(packagePath);
  mkdirSync(join(ws, dir, 'package'), { recursive: true });
  writeFileSync(join(ws, dir, 'package', name), bytes);
  const tokenFile = join(root, 'state', 'imports', sha256, 'token');
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  const importJson = join(ws, dir, 'import.json');
  writeFileSync(importJson, JSON.stringify({ format: 'pf-v02-import/1', importId: sha256, createdAt: new Date().toISOString(), workspace: { path: ws, name: 'team' },
    bindings: [{ profile: 'team', project: 'team' }], dir, package: { path: `${dir}/package/${name}`, name, size: bytes.length, sha256 }, token: tokenFile }));
  const pfStateFile = join(root, 'pf-state.json');
  const pfLog = join(root, 'pf-log.jsonl');
  writeFileSync(pfStateFile, JSON.stringify(pfState(ws, { cells: [{ profile: 'team', state: 'serving', server: TEAM_SERVER }], mappings: { team: { [ws]: 'team' } },
    projects: { team: { repos: [] } } })));
  writeFileSync(pfLog, '');
  const wrapper = join(root, 'pf');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(here, 'import-fake-pf.mjs')}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  return {
    root, home: root, ws, pkg: { sha256 }, out: join(ws, dir), importJson,
    env: { PATH: process.env.PATH, HOME: root, IMPORT_V02_PF: wrapper, FAKE_PF_STATE: pfStateFile, FAKE_PF_LOG: pfLog },
    calls: () => readFileSync(pfLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    writeToken: (url, host = 'localhost:4615') => writeFileSync(tokenFile, JSON.stringify({ version: 1, importId: sha256, token: 'T'.repeat(43), url, host,
      workspace: ws, expiresAt: Date.now() + 86400000 }), { mode: 0o600 }),
  };
}

export function runImport(script, s, command) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, command, s.importJson], { env: s.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('exit', code => {
      let out;
      try { out = JSON.parse(stdout); } catch { out = { raw: stdout, stderr }; }
      resolve({ code, out });
    });
  });
}

export function everyFile(dir) {
  return readdirSync(dir, { recursive: true }).map(rel => join(dir, rel)).filter(path => statSync(path).isFile());
}
