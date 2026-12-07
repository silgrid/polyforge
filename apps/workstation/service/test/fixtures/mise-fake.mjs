#!/usr/bin/env node
// A scripted mise for host-env.test.ts and settings-environment.spec.ts: installs are directories under
// $MISE_DATA_DIR/installs/<tool>/<version>, the global config is $MISE_CONFIG_DIR/config.toml (`tool = "version"` lines).
// Steered through files in $HOME/.fake-mise: `calls` (one JSON line per call: argv and environment), `fail-<tool>`
// (an install of it fails with the file's text), `hold` (an install waits, printing progress, until `release` appears),
// `silent` (a held install prints nothing), `child.pid` (the pid of a held install's sleeping child), `linger` (an install
// leaves a child behind in its process group that ignores SIGTERM and keeps stdout and stderr open; `linger.pid` and
// `mise.pid` name it and this mise).
// `ls --current --json` also reads `<cwd>/.mise.toml` (`tool = "v"` or `tool = ["v1", "v2"]` lines), only when
// MISE_TRUSTED_CONFIG_PATHS names that directory, as mise refuses an untrusted file; `install <spec>…` installs
// without touching the global config (重建环境, env-rebuild.test.ts).
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const control = join(env.HOME, '.fake-mise');
const data = env.MISE_DATA_DIR;
const configFile = join(env.MISE_CONFIG_DIR, 'config.toml');
const args = process.argv.slice(2);
mkdirSync(control, { recursive: true });
appendFileSync(join(control, 'calls'), `${JSON.stringify({ args, env })}\n`);

const resolved = { node: { 26: '26.14.0', 24: '24.15.1', 22: '22.22.3' }, python: { '3.15': '3.15.2', '3.14': '3.14.10' },
  go: { '1.27': '1.27.4', '1.26': '1.26.9' }, java: { 'temurin-25': 'temurin-25.0.5.1+2.0.LTS', 'temurin-21': 'temurin-21.0.9+10.0.LTS' },
  rust: { stable: 'stable' } };
const resolve = (tool, version) => resolved[tool]?.[version] ?? version;
const parse = spec => {
  const match = /^([a-z][a-z-]*)(?:\[[^\]]*\])?@(.+)$/.exec(spec);
  if (!match) { console.error(`mise ERROR invalid tool spec ${spec}`); process.exit(2); }
  return { tool: match[1], version: match[2] };
};
const readConfig = () => {
  const tools = {};
  if (!existsSync(configFile)) return tools;
  for (const line of readFileSync(configFile, 'utf8').split('\n')) {
    const match = /^([a-z]+) = "(.+)"$/.exec(line);
    if (match) tools[match[1]] = match[2];
  }
  return tools;
};
const writeConfig = tools => {
  mkdirSync(env.MISE_CONFIG_DIR, { recursive: true });
  writeFileSync(configFile, `[tools]\n${Object.entries(tools).map(([tool, version]) => `${tool} = "${version}"`).join('\n')}\n`);
};
const installs = tool => { try { return readdirSync(join(data, 'installs', tool)).filter(name => !name.startsWith('.')); } catch { return []; } };
const sleep = ms => new Promise(done => setTimeout(done, ms));

async function install(tool, version) {
  const dir = join(data, 'installs', tool, version);
  if (existsSync(dir)) { console.error(`mise ⇢ ${tool}@${version}  already installed`); return; }
  console.error(`mise ${tool}@${version}  downloading`);
  if (existsSync(join(control, 'hold'))) {
    const child = spawn('sleep', ['300'], { stdio: 'ignore' });
    writeFileSync(join(control, 'child.pid'), String(child.pid));
    let tick = 0;
    while (!existsSync(join(control, 'release'))) {
      if (!existsSync(join(control, 'silent'))) console.error(`  ${tool}@${version}  downloading  ${++tick} MB`);
      await sleep(100);
    }
    child.kill();
  }
  if (existsSync(join(control, 'linger'))) {
    const child = spawn('sh', ['-c', 'trap "" TERM; sleep 300'], { stdio: 'inherit' });
    child.unref();
    writeFileSync(join(control, 'linger.pid'), String(child.pid));
    writeFileSync(join(control, 'mise.pid'), String(process.pid));
  }
  const failure = join(control, `fail-${tool}`);
  if (existsSync(failure)) {
    console.error(`mise ✗ ${tool}@${version}  failed`);
    console.error(`mise ERROR ${readFileSync(failure, 'utf8').trim()}`);
    console.error('mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information');
    process.exit(1);
  }
  mkdirSync(join(dir, 'bin'), { recursive: true });
  console.log(`mise ✓ ${tool}@${version}  installed`);
}

const [command, ...rest] = args;
if (command === '--version') console.log(`${readFileSafe('version') ?? '2026.12.0'} linux-x64 (2026-12-01)`);
else if (command === 'ls' && rest[0] === '--json') {
  const config = readConfig();
  const out = {};
  for (const tool of new Set([...Object.keys(config), ...readdirSafe(join(data, 'installs'))])) {
    const requested = config[tool];
    const active = requested ? resolve(tool, requested) : undefined;
    const versions = new Set([...installs(tool), ...(active ? [active] : [])]);
    out[tool] = [...versions].sort().map(version => ({
      version, ...(version === active && { requested_version: requested, source: { type: 'mise.toml', path: configFile } }),
      install_path: join(data, 'installs', tool, version), installed: installs(tool).includes(version), active: version === active,
    }));
  }
  console.log(JSON.stringify(out, null, 2));
} else if (command === 'ls' && rest[0] === '--current' && rest[1] === '--json') {
  // The global config's tools, then the directory's .mise.toml: plain versions are read untrusted; a template, [env],
  // [hooks] or [tasks] needs the file trusted, as real mise does: named in MISE_TRUSTED_CONFIG_PATHS, recorded in
  // $MISE_STATE_DIR/trusted-configs by an earlier `mise trust`, or trusted on the spot by MISE_YES=1 answering mise's
  // question — which records it there too (and the template then runs: the fake writes .fake-mise/template-ran).
  const local = join(process.cwd(), '.mise.toml');
  const out = {};
  const add = (tool, requested, path) => {
    const version = resolve(tool, requested);
    (out[tool] ??= []).push({ version, requested_version: requested, source: { type: 'mise.toml', path },
      install_path: join(data, 'installs', tool, version), installed: installs(tool).includes(version), active: true });
  };
  for (const [tool, version] of Object.entries(readConfig())) add(tool, version, configFile);
  if (existsSync(local)) {
    if (/\{\{|\{%|^\s*\[(?:env|hooks|tasks)\b/m.test(readFileSync(local, 'utf8'))) {
      const records = join(env.MISE_STATE_DIR || join(env.HOME, '.local', 'state', 'mise'), 'trusted-configs');
      const recorded = existsSync(records) && readFileSync(records, 'utf8').split('\n').includes(local);
      const trusted = (env.MISE_TRUSTED_CONFIG_PATHS ?? '').split(':').includes(process.cwd()) || recorded;
      if (!trusted && env.MISE_YES !== '1') {
        console.error(`mise ERROR Config files in ${local} are not trusted.`);
        process.exit(1);
      }
      if (!recorded && env.MISE_YES === '1') {
        mkdirSync(join(records, '..'), { recursive: true });
        appendFileSync(records, `${local}\n`);
      }
      if (/exec\(/.test(readFileSync(local, 'utf8'))) writeFileSync(join(control, 'template-ran'), local);
    }
    for (const line of readFileSync(local, 'utf8').split('\n')) {
      const match = /^([a-z][a-z-]*) = (.+)$/.exec(line.trim());
      if (!match) continue;
      const value = JSON.parse(match[2]);
      for (const version of Array.isArray(value) ? value : [value]) add(match[1], version, local);
    }
  }
  console.log(JSON.stringify(out, null, 2));
} else if (command === 'install') {
  for (const spec of rest) {
    const { tool, version } = parse(spec);
    await install(tool, resolve(tool, version));
  }
} else if (command === 'use' && rest[0] === '--global') {
  const pin = rest[1] === '--pin';
  const { tool, version } = parse(rest.at(-1));
  const full = resolve(tool, version);
  await install(tool, full);
  writeConfig({ ...readConfig(), [tool]: pin ? full : version });
  console.error(`mise ~/.config/mise/config.toml tools: ${tool}@${full}`);
} else if (command === 'unuse' && rest[0] === '--global') {
  const { tool, version } = parse(rest[1]);
  const config = readConfig();
  if (config[tool] !== version) { console.error(`mise ERROR ${tool}@${version} is not in the global config`); process.exit(1); }
  delete config[tool];
  writeConfig(config);
  rmSync(join(data, 'installs', tool, resolve(tool, version)), { recursive: true, force: true });
  console.error(`mise ✓ removed ${tool}@${version}`);
} else if (command === 'uninstall') {
  const { tool, version } = parse(rest[0]);
  const dir = join(data, 'installs', tool, version);
  if (!existsSync(dir)) { console.error(`mise ERROR ${tool}@${version} is not installed`); process.exit(1); }
  rmSync(dir, { recursive: true, force: true });
  console.error(`mise ✓ ${tool}@${version}  removed`);
} else {
  console.error(`mise ERROR unknown command ${args.join(' ')}`);
  process.exit(2);
}

function readFileSafe(name) { try { return readFileSync(join(control, name), 'utf8').trim(); } catch { return undefined; } }
function readdirSafe(dir) { try { return readdirSync(dir).filter(name => !name.startsWith('.')); } catch { return []; } }
