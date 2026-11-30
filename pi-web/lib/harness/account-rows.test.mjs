// carries: lib/harness/account-rows.ts
// polyforge#142 (85a2, AC1/AC7): the Cell-row model the account page renders
// — built purely from the doctor cells facts, the adapter capabilities and
// the per-source pi checks, with the field list of the ticket (状态、来源含
// 「共享 default」、配置根、凭据是否跟随配置目录、步骤能否使用及原因) as the
// independent expectation, and the keychain hint (AC7) when a harness's
// credentials do not follow its config root. polyforge#292: every Cell's
// claude row is the operator's ~/.claude (source_kind operator) — 「共享
// default」 and an own directory are pi's alone — and the operator's login
// that `claude auth status` reports for that same dir makes the row usable
// (a macOS OAuth login lives in the Keychain, never in a credentials file).
import "#test-env";
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildAccountCellRow } = await jiti.import("./account-rows.ts");

const CLAUDE_HOME = "/home/op/.claude";
const CAPS = {
  pi: { id: "pi", credentialsFollowConfigRoot: true },
  claude: { id: "claude", credentialsFollowConfigRoot: true },
};
/** No `claude auth status` answer (claude missing, or unparsable). */
const NO_LOGIN = { loggedIn: null, configDirectory: null };
/** The operator is signed out of ~/.claude. */
const LOGGED_OUT = { loggedIn: false, configDirectory: CLAUDE_HOME };
/** The operator is signed in to ~/.claude (a Keychain login on macOS). */
const LOGGED_IN = { loggedIn: true, configDirectory: CLAUDE_HOME };
const cell = (over) => ({
  profile: "default",
  harnesses: {
    pi: { configRoot: "/h/default/step-agent", credential: "set", source: "/home/op/.pi/agent", sourceKind: "operator" },
    claude: {
      configRoot: CLAUDE_HOME,
      source: CLAUDE_HOME, sourceKind: "operator",
      settingsEnv: { ANTHROPIC_AUTH_TOKEN: "set", ANTHROPIC_API_KEY: "unset", ANTHROPIC_BASE_URL: "unset", CLAUDE_CONFIG_DIR: "unset" },
      credentialsFile: "absent",
    },
  },
  ...over,
});

test("a Cell row carries every field of the ticket's list, per harness", () => {
  const row = buildAccountCellRow(cell({}), CAPS, new Map(), NO_LOGIN);
  assert.equal(row.profile, "default");
  assert.equal(row.executionDisabled, null);
  assert.equal(row.probeError, null);
  assert.deepEqual(row.harnessOrder, ["pi", "claude"]);
  const pi = row.harnesses.pi;
  assert.deepEqual(pi, {
    id: "pi", configRoot: "/h/default/step-agent", credential: "set",
    status: "unknown", authType: null, checkReason: null,
    source: "/home/op/.pi/agent", sourceKind: "operator",
    credentialsFollow: true, keychainHint: false,
    credentialKinds: null, credentialsFile: null,
    usable: true, reason: null,
  });
  const claude = row.harnesses.claude;
  assert.deepEqual(claude.credentialKinds, { oauthToken: false, apiKey: false, gateway: false });
  assert.equal(claude.credential, "set");
  assert.equal(claude.credentialsFile, "absent");
  assert.equal(claude.usable, true);
  assert.equal(claude.reason, null);

  // the gateway pair (BASE_URL + AUTH_TOKEN) is its own kind (Q3)
  const gateway = buildAccountCellRow(cell({
    harnesses: {
      pi: { configRoot: "/h/x/step-agent", credential: "set", source: "/s", sourceKind: "directory" },
      claude: { configRoot: CLAUDE_HOME, source: CLAUDE_HOME, sourceKind: "operator",
        settingsEnv: { ANTHROPIC_AUTH_TOKEN: "set", ANTHROPIC_BASE_URL: "set", ANTHROPIC_API_KEY: "unset", CLAUDE_CONFIG_DIR: "unset" },
        credentialsFile: "absent" },
    },
  }), CAPS, new Map(), NO_LOGIN);
  assert.deepEqual(gateway.harnesses.claude.credentialKinds, { oauthToken: false, apiKey: false, gateway: true });
  // the operator's own OAuth login in ~/.claude keeps the step usable
  const residual = buildAccountCellRow(cell({
    harnesses: {
      pi: { configRoot: "/h/y/step-agent", credential: "unset", source: "/s", sourceKind: "directory" },
      claude: { configRoot: CLAUDE_HOME, source: CLAUDE_HOME, sourceKind: "operator",
        settingsEnv: { ANTHROPIC_AUTH_TOKEN: "unset", ANTHROPIC_BASE_URL: "unset", ANTHROPIC_API_KEY: "unset", CLAUDE_CONFIG_DIR: "unset" },
        credentialsFile: "present" },
    },
  }), CAPS, new Map(), NO_LOGIN);
  assert.equal(residual.harnesses.claude.credential, "unset");
  assert.equal(residual.harnesses.claude.usable, true);
  assert.ok(residual.harnesses.claude.reason === null || !residual.harnesses.claude.reason.includes("no credential"));
});

test("pi's source kinds mark shared-default and independent directories (含「共享 default」); claude is the operator's ~/.claude on every Cell", () => {
  const shared = buildAccountCellRow(cell({
    profile: "beta",
    harnesses: {
      pi: { configRoot: "/h/beta/step-agent", credential: "unset", source: "/home/op/.pi/agent", sourceKind: "shared-default" },
      claude: { configRoot: CLAUDE_HOME, source: CLAUDE_HOME, sourceKind: "operator", settingsEnv: {}, credentialsFile: "absent" },
    },
  }), CAPS, new Map(), LOGGED_OUT);
  assert.equal(shared.harnesses.pi.sourceKind, "shared-default");
  assert.equal(shared.harnesses.claude.sourceKind, "operator");
  assert.equal(shared.harnesses.claude.configRoot, CLAUDE_HOME);
  // no env credential and no OAuth login: the step cannot use claude, and the
  // reason names the operator's ~/.claude — never a per-Cell claude-config
  assert.equal(shared.harnesses.claude.usable, false);
  const reason = shared.harnesses.claude.reason ?? "";
  assert.ok(reason.includes("no credential") && reason.includes("~/.claude") && reason.includes("OAuth"), reason);
  assert.ok(!reason.includes("claude-config"), reason);

  const own = buildAccountCellRow(cell({
    profile: "gamma",
    harnesses: {
      pi: { configRoot: "/h/gamma/step-agent", credential: "set", source: "/srv/own", sourceKind: "directory" },
      claude: { configRoot: CLAUDE_HOME, source: CLAUDE_HOME, sourceKind: "operator", settingsEnv: { CLAUDE_CODE_OAUTH_TOKEN: "set", ANTHROPIC_API_KEY: "unset", ANTHROPIC_AUTH_TOKEN: "unset", ANTHROPIC_BASE_URL: "unset" }, credentialsFile: "absent" },
    },
  }), CAPS, new Map(), NO_LOGIN);
  assert.equal(own.harnesses.pi.source, "/srv/own");
  assert.equal(own.harnesses.claude.sourceKind, "operator");
  assert.deepEqual(own.harnesses.claude.credentialKinds, { oauthToken: true, apiKey: false, gateway: false });
});

test("a harness whose credentials do not follow the config root carries the keychain hint (AC7)", () => {
  const caps = { ...CAPS, claude: { id: "claude", credentialsFollowConfigRoot: false } };
  const row = buildAccountCellRow(cell({}), caps, new Map(), NO_LOGIN);
  assert.equal(row.harnesses.claude.keychainHint, true);
  assert.equal(row.harnesses.claude.credentialsFollow, false);
  assert.equal(row.harnesses.pi.keychainHint, false);
});

/** A claude row with no env credential and no credentials file: the facts
 * a macOS operator's ~/.claude reports when its OAuth login is in the
 * Keychain. */
const keychainOnly = (profile = "default") => cell({
  profile,
  harnesses: {
    pi: { configRoot: `/h/${profile}/step-agent`, credential: "set", source: "/home/op/.pi/agent", sourceKind: "operator" },
    claude: { configRoot: CLAUDE_HOME, source: CLAUDE_HOME, sourceKind: "operator",
      settingsEnv: { ANTHROPIC_AUTH_TOKEN: "unset", ANTHROPIC_BASE_URL: "unset", ANTHROPIC_API_KEY: "unset", CLAUDE_CODE_OAUTH_TOKEN: "unset" },
      credentialsFile: "absent" },
  },
});

test("only a Keychain login (auth status logged in, no env credential, no credentials file) → ready and usable by steps (polyforge#292)", () => {
  const macCaps = { ...CAPS, claude: { id: "claude", credentialsFollowConfigRoot: false } };
  for (const profile of ["default", "beta"]) {
    const claude = buildAccountCellRow(keychainOnly(profile), macCaps, new Map(), LOGGED_IN).harnesses.claude;
    assert.equal(claude.credential, "unset");
    assert.equal(claude.credentialsFile, "absent");
    assert.equal(claude.status, "ready", profile);
    assert.equal(claude.usable, true, profile);
    assert.equal(claude.reason, null, profile);
    // the hint explains the Keychain; it no longer marks the step unusable
    assert.equal(claude.keychainHint, true);
  }
});

test("the operator's login counts only when signed in to the very config dir the daemon reports", () => {
  // signed out, or no status at all: the row stays not ready, with its reason
  for (const login of [LOGGED_OUT, NO_LOGIN]) {
    const claude = buildAccountCellRow(keychainOnly(), CAPS, new Map(), login).harnesses.claude;
    assert.equal(claude.status, "not_ready", JSON.stringify(login));
    assert.equal(claude.usable, false, JSON.stringify(login));
    assert.ok(claude.reason?.includes("no credential"), claude.reason ?? "");
  }
  // a login answered for another dir is not this row's login
  const other = buildAccountCellRow(keychainOnly(), CAPS, new Map(), { loggedIn: true, configDirectory: "/srv/pi-web-own-claude" }).harnesses.claude;
  assert.equal(other.status, "not_ready");
  assert.equal(other.usable, false);
  // an execution-disabled Cell stays unusable whatever the login says
  const disabled = buildAccountCellRow({ ...keychainOnly(), executionDisabled: "no workspace configured" }, CAPS, new Map(), LOGGED_IN).harnesses.claude;
  assert.equal(disabled.status, "ready");
  assert.equal(disabled.usable, false);
  assert.equal(disabled.reason, "no workspace configured");
});

test("an execution-disabled Cell and a probe error are carried whole, never faked", () => {
  const disabled = buildAccountCellRow(cell({ executionDisabled: "no workspace configured — add a mapping" }), CAPS, new Map(), NO_LOGIN);
  assert.equal(disabled.executionDisabled, "no workspace configured — add a mapping");
  assert.equal(disabled.harnesses.pi.usable, false);
  assert.equal(disabled.harnesses.claude.usable, false);
  assert.ok(disabled.harnesses.pi.reason && disabled.harnesses.pi.reason.includes("no workspace configured"));

  const broken = buildAccountCellRow({ profile: "delta", probeError: "the daemon does not answer" }, CAPS, new Map(), NO_LOGIN);
  assert.equal(broken.probeError, "the daemon does not answer");
  assert.equal(broken.harnesses.pi.configRoot, null);
  assert.equal(broken.harnesses.pi.usable, false);
  assert.equal(broken.harnesses.claude.status, "unknown");
});

test("the per-source pi check feeds the row: ready with a type, not_ready with the reason", () => {
  const checks = new Map([
    ["/home/op/.pi/agent", { sourceDir: "/home/op/.pi/agent", status: "ready", authType: "api_key", reason: null }],
  ]);
  const row = buildAccountCellRow(cell({}), CAPS, checks, NO_LOGIN);
  assert.deepEqual(row.harnesses.pi, {
    ...row.harnesses.pi,
    status: "ready", authType: "api_key", checkReason: null,
  });
  const failed = new Map([
    ["/home/op/.pi/agent", { sourceDir: "/home/op/.pi/agent", status: "not_ready", authType: null, reason: "credentials_not_configured" }],
  ]);
  const row2 = buildAccountCellRow(cell({ profile: "beta" }), CAPS, failed, NO_LOGIN);
  assert.equal(row2.harnesses.pi.status, "not_ready");
  assert.equal(row2.harnesses.pi.checkReason, "credentials_not_configured");
  assert.equal(row2.harnesses.pi.usable, false);
  assert.ok(row2.harnesses.pi.reason && row2.harnesses.pi.reason.includes("credentials_not_configured"));
});
