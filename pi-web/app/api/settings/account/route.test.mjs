// carries: app/api/settings/account/route.ts, lib/harness/account.ts, lib/polyforge-doctor.ts, lib/harness/claude.ts
// polyforge#142 (85a2, AC1/AC6): the account route against stubbed claude,
// pi and pf binaries and a throwaway HOME. The GET composes the
// interactive claude card and the per-Cell rows from one doctor read (pi's
// three Cell kinds: default, shared-default, an independent source; every
// Cell's claude row is the operator's ~/.claude — polyforge#292); the POST
// writes a credential into the native env block of the operator's
// ~/.claude/settings.json, its one target. pi-web's own CLAUDE_CONFIG_DIR
// points at another dir throughout: the card, its `claude auth status` run
// and the write all follow $HOME/.claude — the dir the daemon's steps use —
// and the other dir is never read for the card nor written. Every sentinel
// planted in the fixtures — and every value the tests write — must survive
// in the files alone: never in a response, never in an argv the stubs
// receive.
import "#test-env";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-account-route-"));
const home = path.join(scratch, "home");
const data = path.join(scratch, "data");
const opDir = path.join(home, ".pi", "agent");
const ownDir = path.join(scratch, "own-agent");
const claudeHome = path.join(home, ".claude");
// pi-web's own inherited CLAUDE_CONFIG_DIR: its interactive sessions' dir,
// never the steps' — the account route must neither show nor write it
const piWebClaude = path.join(scratch, "pi-web-claude");
const binDir = path.join(scratch, "bin");
for (const dir of [opDir, claudeHome, piWebClaude, binDir, data,
  path.join(data, "cells", "default", "step-agent"),
  ownDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
// the interactive session's settings.json: a gateway pair plus an OAuth
// mint, all sentinel values
fs.writeFileSync(path.join(claudeHome, "settings.json"), JSON.stringify({
  model: "opus",
  env: {
    ANTHROPIC_AUTH_TOKEN: "RT-SENTINEL-INTER-TOKEN",
    ANTHROPIC_BASE_URL: "https://gw.example",
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-RT-SENTINEL-INTER-OAUTH",
    OTHER_FLAG: "plain",
  },
}, null, 2));
// pi-web's own dir carries an API key only, so a card read from it would
// differ from the operator's ~/.claude
const PI_WEB_CLAUDE_SETTINGS = `${JSON.stringify({ env: { ANTHROPIC_API_KEY: "RT-SENTINEL-PIWEB-OWN" } }, null, 2)}\n`;
fs.writeFileSync(path.join(piWebClaude, "settings.json"), PI_WEB_CLAUDE_SETTINGS);
// a pi-shaped auth.json under ~/.claude: were claude's source fed to the pi
// checks, a pi check would spawn against it
fs.writeFileSync(path.join(claudeHome, "auth.json"), JSON.stringify({ anthropic: { type: "oauth" } }));
// the pi credential sources the pf stub reports
fs.writeFileSync(path.join(opDir, "settings.json"), JSON.stringify({ defaultProvider: "sub2api" }));
fs.writeFileSync(path.join(opDir, "auth.json"), JSON.stringify({ sub2api: { type: "api_key", key: "RT-SENTINEL-PI-OP" } }));
fs.writeFileSync(path.join(ownDir, "settings.json"), JSON.stringify({ defaultProvider: "kimi" }));
fs.writeFileSync(path.join(ownDir, "auth.json"), JSON.stringify({ kimi: { type: "oauth", key: "RT-SENTINEL-PI-OWN" } }));

// the doctor answer of the pf stub: pi's three Cell kinds, and every Cell's
// claude entry the operator's ~/.claude (polyforge#292)
const DOCTOR = JSON.stringify({
  ok: true, checks: [],
  cells: {
    default: {
      harnesses: {
        pi: { bin: "pi", found: true, config_root: path.join(data, "cells", "default", "step-agent"), credential: "set", source: opDir, source_kind: "operator" },
        claude: { bin: "claude", found: true, config_root: claudeHome, source: claudeHome, source_kind: "operator",
          settings_env: { ANTHROPIC_AUTH_TOKEN: "set", ANTHROPIC_API_KEY: "unset", ANTHROPIC_BASE_URL: "set", CLAUDE_CODE_OAUTH_TOKEN: "unset" }, credentials_file: "absent" },
      },
    },
    beta: {
      harnesses: {
        pi: { config_root: path.join(data, "cells", "beta", "step-agent"), credential: "unset", source: opDir, source_kind: "shared-default" },
        claude: { config_root: claudeHome, source: claudeHome, source_kind: "operator", settings_env: {}, credentials_file: "absent" },
      },
    },
    gamma: {
      harnesses: {
        pi: { config_root: path.join(data, "cells", "gamma", "step-agent"), credential: "set", source: ownDir, source_kind: "directory" },
        claude: { config_root: claudeHome, source: claudeHome, source_kind: "operator", settings_env: {}, credentials_file: "absent" },
      },
    },
  },
});

// the stub binaries. claude answers `auth status` itself — for the config
// dir claude would resolve, $CLAUDE_CONFIG_DIR else $HOME/.claude — and
// delegates the initialize probe to the recorded stub; pi answers per
// PI_CODING_AGENT_DIR; pf answers the doctor. Each records the argv it
// received (never a value); the auth status run also records the names of
// the config-dir and credential variables it inherited (names only).
const claudeLog = path.join(scratch, "claude-calls.jsonl");
const claudeEnvLog = path.join(scratch, "claude-status-env.txt");
const piLog = path.join(scratch, "pi-calls.jsonl");
const pfLog = path.join(scratch, "pf-calls.jsonl");
fs.writeFileSync(path.join(binDir, "claude"), `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '%s\\n' '{"argv":"'"$*"'"}}' >> ${JSON.stringify(claudeLog)}
  env | cut -d= -f1 | grep -E '^(CLAUDE_CONFIG_DIR|CLAUDECODE|CLAUDE_CODE_|ANTHROPIC_)' >> ${JSON.stringify(claudeEnvLog)}
  echo '{"loggedIn":true,"authMethod":"claude.ai","configDirectory":"'"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"'"}'
  exit 0
fi
export PI_TEST_CLAUDE_STUB_VERSION=\${PI_TEST_CLAUDE_STUB_VERSION:-2.1.326}
exec node ${path.join(here, "..", "..", "..", "..", "lib", "__fixtures__", "claude-stub", "claude.mjs")} "$@"
`);
fs.writeFileSync(path.join(binDir, "pi"), `#!/usr/bin/env node
const fs = require("node:fs");
const log = ${JSON.stringify(piLog)};
fs.appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), dir: process.env.PI_CODING_AGENT_DIR ?? "", envNames: Object.keys(process.env).sort() }) + "\\n");
const dir = process.env.PI_CODING_AGENT_DIR ?? "";
const body = dir === ${JSON.stringify(ownDir)}
  ? { status: "not_ready", provider: "kimi", reason: "credentials_not_configured" }
  : { status: "ready", provider: "sub2api", authType: "api_key" };
process.stdout.write(JSON.stringify(body));
`);
fs.writeFileSync(path.join(binDir, "pf"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(pfLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(${JSON.stringify(DOCTOR)});
`);
for (const name of ["claude", "pi", "pf"]) fs.chmodSync(path.join(binDir, name), 0o755);

process.env.HOME = home;
process.env.CLAUDE_CONFIG_DIR = piWebClaude;
// pi-web's own claude credential variables: a step never sees them
// (runtime/claudespawn.go strips every inherited ANTHROPIC_*)
process.env.ANTHROPIC_BASE_URL = "https://pi-web-own.example";
process.env.PF_BIN = path.join(binDir, "pf");
process.env.PI_TEST_CLAUDE_STUB_LOG = path.join(scratch, "stub.jsonl");
process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS;

const SENTINELS = [
  "RT-SENTINEL-INTER-TOKEN", "RT-SENTINEL-INTER-OAUTH", "RT-SENTINEL-PIWEB-OWN",
  "RT-SENTINEL-PI-OP", "RT-SENTINEL-PI-OWN", "RT-SENTINEL-NEW-KEY", "RT-SENTINEL-NEW-TOKEN",
];

test.after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const route = await jiti.import("./route.ts");

const noSentinel = (text) => {
  for (const sentinel of SENTINELS) assert.ok(!text.includes(sentinel), `the response leaks ${sentinel}`);
};

const request = (init) => new Request("http://localhost/api/settings/account", {
  headers: { host: "localhost" },
  ...init,
});
async function get() {
  const response = await route.GET(request({}));
  return { status: response.status, body: await response.json() };
}
async function post(body) {
  const response = await route.POST(request({
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, text: await response.text() };
}

test("GET: the interactive card marks the Console profile Q3 names — present only as a fact, never read (review r1#6)", async () => {
  // absent in the throwaway home
  const bare = await get();
  assert.equal(bare.body.claude.consoleProfile, "absent", "no ~/.config/anthropic in the fixture home");
  // present once the directory exists — the route stats it, never reads it
  fs.mkdirSync(path.join(home, ".config", "anthropic"), { recursive: true });
  const marked = await get();
  assert.equal(marked.body.claude.consoleProfile, "present");
  noSentinel(JSON.stringify(marked.body));
  // and a marker file inside it never reaches the answer
  fs.writeFileSync(path.join(home, ".config", "anthropic", "keep"), "RT-SENTINEL-CONSOLE");
  const after = await get();
  noSentinel(JSON.stringify(after.body));
  assert.equal(after.body.claude.consoleProfile, "present");
  fs.rmSync(path.join(home, ".config", "anthropic"), { recursive: true, force: true });
});

test("GET: the interactive claude card and the three Cell kinds, no value anywhere (AC1)", async () => {
  fs.writeFileSync(piLog, "");
  const { status, body } = await get();
  assert.equal(status, 200);
  noSentinel(JSON.stringify(body));
  // the card: the stub's auth status plus the settings env names, both of
  // the operator's ~/.claude although pi-web's CLAUDE_CONFIG_DIR names
  // another dir (whose ANTHROPIC_API_KEY would read true)
  assert.deepEqual(body.claude, {
    available: true, loggedIn: true, authMethod: "claude.ai", configDirectory: claudeHome,
    envCredentials: { ANTHROPIC_AUTH_TOKEN: true, ANTHROPIC_BASE_URL: true, CLAUDE_CODE_OAUTH_TOKEN: true, ANTHROPIC_API_KEY: false },
    consoleProfile: "absent",
  });
  // the Cell rows: default first, then the named Cells
  assert.deepEqual(body.cells.map((c) => c.profile), ["default", "beta", "gamma"]);
  const def = body.cells[0];
  assert.equal(def.harnesses.pi.sourceKind, "operator");
  assert.equal(def.harnesses.pi.status, "ready");
  assert.equal(def.harnesses.pi.authType, "api_key");
  assert.equal(def.harnesses.claude.credentialKinds.gateway, true);
  const beta = body.cells[1];
  assert.equal(beta.harnesses.pi.sourceKind, "shared-default");
  assert.equal(beta.harnesses.claude.configRoot, claudeHome);
  assert.equal(beta.harnesses.claude.sourceKind, "operator");
  // no env credential and no credentials file, but the operator's login of
  // that same ~/.claude (auth status, a Keychain login on macOS): ready
  assert.equal(beta.harnesses.claude.credential, "unset");
  assert.equal(beta.harnesses.claude.credentialsFile, "absent");
  assert.equal(beta.harnesses.claude.status, "ready");
  assert.equal(beta.harnesses.claude.usable, true);
  assert.equal(beta.harnesses.claude.reason, null);
  const gamma = body.cells[2];
  assert.equal(gamma.harnesses.pi.source, ownDir);
  assert.equal(gamma.harnesses.pi.sourceKind, "directory");
  assert.equal(gamma.harnesses.pi.status, "not_ready");
  assert.equal(gamma.harnesses.pi.checkReason, "credentials_not_configured");
  assert.equal(gamma.harnesses.pi.usable, false);
  // the pi checks ran once per distinct pi source dir — never against
  // claude's ~/.claude — every one with --no-refresh and never
  // --credentials or a print-*
  const calls = fs.readFileSync(piLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(calls.map((call) => call.dir).sort(), [opDir, ownDir].sort());
  for (const call of calls) {
    assert.equal(call.argv[call.argv.length - 1], "--no-refresh");
    assert.ok(!call.argv.includes("--credentials"));
    assert.ok(call.argv.every((word) => !word.startsWith("print-")));
  }
  // one doctor read per GET, argv as declared
  const pfCalls = fs.readFileSync(pfLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(pfCalls[0], ["--json", "doctor"]);
  // the claude status run: auth status alone, no value argument
  const claudeCalls = fs.readFileSync(claudeLog, "utf8").trim().split("\n").map((l) => l.replace(/^.*"argv":"([^"]*)".*$/, "$1").split(" ").filter(Boolean));
  assert.ok(claudeCalls.some((argv) => argv.join(" ") === "auth status"));
  for (const argv of claudeCalls) {
    for (const word of argv) assert.ok(!word.includes("RT-SENTINEL"), `the claude argv carries a value: ${word}`);
  }
  // the status run sees the step's view: no CLAUDE_CONFIG_DIR (claude
  // resolves $HOME/.claude), no ANTHROPIC_* / CLAUDE_CODE_* of pi-web's
  const inherited = fs.existsSync(claudeEnvLog) ? fs.readFileSync(claudeEnvLog, "utf8").trim() : "";
  assert.equal(inherited, "", `the claude auth status run inherited: ${inherited}`);
});

/** Every settings.json under the data root (none: a Cell has no claude
 *  config dir of its own to write). */
function dataSettingsFiles(dir = data) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...dataSettingsFiles(full));
    else if (entry.name === "settings.json") out.push(full);
  }
  return out;
}

test("POST: the credential lands in the native env block of the operator's ~/.claude/settings.json alone (AC6, polyforge#292)", async () => {
  fs.writeFileSync(piLog, "");
  // pi-web's own CLAUDE_CONFIG_DIR names another dir: the write follows the
  // steps' $HOME/.claude regardless, and that other dir stays untouched
  assert.equal(process.env.CLAUDE_CONFIG_DIR, piWebClaude);
  const written = await post({ kind: "api-key", value: "RT-SENTINEL-NEW-KEY" });
  assert.equal(written.status, 200);
  noSentinel(written.text);
  // the answer keeps its shape: one result, the interactive target
  assert.deepEqual(JSON.parse(written.text), { results: [{ target: "interactive", status: "written" }] });
  // the file carries the value; other keys are kept
  const interactive = JSON.parse(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"));
  assert.equal(interactive.env.ANTHROPIC_API_KEY, "RT-SENTINEL-NEW-KEY");
  assert.equal(interactive.env.ANTHROPIC_AUTH_TOKEN, "RT-SENTINEL-INTER-TOKEN");
  assert.equal(interactive.env.OTHER_FLAG, "plain");
  assert.equal(interactive.model, "opus");
  // nothing landed under the data root: no per-Cell claude config is written
  assert.deepEqual(dataSettingsFiles(), []);
  // pi-web's own claude config dir is byte-for-byte untouched
  assert.equal(fs.readFileSync(path.join(piWebClaude, "settings.json"), "utf8"), PI_WEB_CLAUDE_SETTINGS);
  assert.deepEqual(fs.readdirSync(piWebClaude), ["settings.json"]);
  // the value never reached an argv
  for (const log of [piLog, claudeLog, pfLog]) {
    if (!fs.existsSync(log)) continue;
    assert.ok(!fs.readFileSync(log, "utf8").includes("RT-SENTINEL-NEW-KEY"), `the value reached an argv: ${log}`);
  }
  // a gateway credential lands with its base URL
  const gateway = await post({ kind: "gateway", value: "RT-SENTINEL-NEW-TOKEN", baseUrl: "https://gw2.example" });
  assert.equal(gateway.status, 200);
  noSentinel(gateway.text);
  assert.deepEqual(JSON.parse(gateway.text).results, [{ target: "interactive", status: "written" }]);
  const after = JSON.parse(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"));
  assert.equal(after.env.ANTHROPIC_AUTH_TOKEN, "RT-SENTINEL-NEW-TOKEN");
  assert.equal(after.env.ANTHROPIC_BASE_URL, "https://gw2.example");
  assert.equal(after.env.OTHER_FLAG, "plain");
  assert.equal(fs.readFileSync(path.join(piWebClaude, "settings.json"), "utf8"), PI_WEB_CLAUDE_SETTINGS);
});

test("POST: a Cell target, a targets list or 沿用交互会话的值 is refused before any write (polyforge#292)", async () => {
  const before = fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8");
  for (const body of [
    { kind: "api-key", value: "RT-SENTINEL-NEW-KEY", targets: ["beta"] },
    { kind: "api-key", value: "RT-SENTINEL-NEW-KEY", targets: ["interactive", "default"] },
    { kind: "api-key", value: "RT-SENTINEL-NEW-KEY", targets: ["interactive"] },
    { kind: "oauth-token", useInteractive: true },
    { kind: "api-key", value: "RT-SENTINEL-NEW-KEY", useInteractive: false },
  ]) {
    const refused = await post(body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    noSentinel(refused.text);
    assert.equal(JSON.parse(refused.text).code, "invalid-request");
  }
  assert.equal(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"), before, "a refused body wrote the file");
  assert.deepEqual(dataSettingsFiles(), []);
});

test("POST: an unrecognized format is refused with the file untouched; the gate refuses an unknown version", async () => {
  const kept = fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8");
  // a torn settings.json: an unrecognized format must be refused, never overwritten
  fs.writeFileSync(path.join(claudeHome, "settings.json"), "{not json");
  try {
    const torn = await post({ kind: "api-key", value: "RT-SENTINEL-NEW-KEY" });
    assert.equal(torn.status, 200);
    const results = JSON.parse(torn.text).results;
    assert.equal(results.length, 1);
    assert.equal(results[0].target, "interactive");
    assert.equal(results[0].status, "refused");
    assert.equal(results[0].code, "account-write-refused");
    assert.ok(results[0].reason.includes("unrecognized"), results[0].reason);
    noSentinel(torn.text);
    assert.equal(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"), "{not json");
  } finally {
    fs.writeFileSync(path.join(claudeHome, "settings.json"), kept);
  }
  // an unknown claude version refuses every write through the shared gate:
  // a second stub directory (the probe caches per binary path) answers
  // 9.9.9, and the route resolves claude from PATH
  const gatedBin = path.join(scratch, "gated-bin");
  fs.mkdirSync(gatedBin);
  fs.writeFileSync(path.join(gatedBin, "claude"), `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo '{}'; exit 0; fi
export PI_TEST_CLAUDE_STUB_VERSION=9.9.9
exec node ${path.join(here, "..", "..", "..", "..", "lib", "__fixtures__", "claude-stub", "claude.mjs")} "$@"
`);
  fs.chmodSync(path.join(gatedBin, "claude"), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${gatedBin}${path.delimiter}${originalPath}`;
  try {
    const gated = await post({ kind: "api-key", value: "RT-SENTINEL-NEW-KEY" });
    assert.equal(gated.status, 200);
    const results = JSON.parse(gated.text).results;
    assert.equal(results[0].status, "refused");
    assert.ok(results[0].reason.includes("9.9.9"), results[0].reason);
  } finally {
    process.env.PATH = originalPath;
  }
});

test("POST: a malformed body is a 400 before any write", async () => {
  const before = fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8");
  for (const body of [
    {},
    { kind: "no-such", value: "x" },
    { kind: "api-key" },
    { kind: "api-key", value: "" },
    { kind: "gateway", value: "x" },
  ]) {
    const refused = await post(body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.ok(!refused.text.includes("SENTINEL"));
  }
  assert.equal(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"), before);
});
