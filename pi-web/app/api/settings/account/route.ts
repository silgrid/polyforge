// The account route (polyforge#142, 85a2 AC1/AC6): the account page's one
// read and its one write. GET composes the claude card (the safe `claude
// auth status` run plus the settings env block's credential key names) and
// the per-Cell rows from one `pf --json doctor` read (Q8: the page's 刷新
// runs the full doctor and caches), with a `pi auth check --provider <p>
// --json --no-refresh` per distinct pi model-credential source dir. POST
// writes a credential into the native env block of the operator's
// ~/.claude/settings.json (the one write target, `interactive`) through the
// claude adapter's gated write: every Cell's claude steps run on that one
// config dir (polyforge#292), so a Cell has no claude credential of its
// own to write. The card, the status run and the write all target
// $HOME/.claude (stepClaudeConfigDir()) — never pi-web's own inherited
// CLAUDE_CONFIG_DIR, which the steps never see. No response, no log line
// and no spawn argv ever carries a value; values live in the native file
// alone. Behind the API guard like every /api route; JSON-only POST,
// validated before any write.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { claudeSessionStatus, piStepStatus, stepClaudeConfigDir, stepClaudeEnv } from "@/lib/harness/account";
import { buildAccountCellRow, type AccountCellRow } from "@/lib/harness/account-rows";
import type { HarnessCapabilityFacts, PiStepCheck } from "@/lib/harness/account-rows-facts";
import { ensureDefaultHarnesses } from "@/lib/harness/adapters";
import { readDoctorCells } from "@/lib/polyforge-doctor";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The operator's ~/.claude settings env block's credential key names,
 * set/unset only (the card's 凭据类型与来源 beside the auth status). */
const INTERACTIVE_CREDENTIAL_KEYS = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"] as const;

function interactiveEnvCredentials(configDir: string): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const key of INTERACTIVE_CREDENTIAL_KEYS) out[key] = false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
    const env = (parsed as Record<string, unknown>).env;
    if (typeof env !== "object" || env === null || Array.isArray(env)) return out;
    for (const key of INTERACTIVE_CREDENTIAL_KEYS) {
      out[key] = typeof (env as Record<string, unknown>)[key] === "string" && ((env as Record<string, unknown>)[key] as string) !== "";
    }
  } catch {
    // absent or torn: all unset, never an error
  }
  return out;
}

/**
 * The Console profile Q3 names (the 2026-11-19 revision): a login under
 * ~/.config/anthropic — the operator's real home, not isolated by
 * CLAUDE_CONFIG_DIR — that a step without its own env credential may fall
 * back to. Stat only: present/absent, never read, never a value.
 */
function consoleProfileFact(): "present" | "absent" {
  try {
    return existsSync(join(homedir(), ".config", "anthropic")) ? "present" : "absent";
  } catch {
    return "absent";
  }
}

/** The adapters' capability slice the rows need. */
function capabilityFacts(): Record<string, HarnessCapabilityFacts> {
  const caps: Record<string, HarnessCapabilityFacts> = {};
  for (const adapter of ensureDefaultHarnesses()) {
    caps[adapter.id] = { id: adapter.id, credentialsFollowConfigRoot: adapter.capabilities.credentialsFollowConfigRoot };
  }
  return caps;
}

export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "request-denied", message: "Untrusted API request" }, { status: 403 });
  }
  const [claude, doctor] = await Promise.all([claudeSessionStatus(), readDoctorCells()]);
  const cells: AccountCellRow[] = [];
  if (doctor.cells) {
    const caps = capabilityFacts();
    // one pi check per distinct pi model-credential source dir (a
    // shared-default Cell answers once with the Cell it shares); claude's
    // source is the operator's ~/.claude, never a pi check's
    const sources = new Set<string>();
    for (const cell of doctor.cells) {
      const source = cell.harnesses?.pi?.source;
      if (typeof source === "string" && source !== "") sources.add(source);
    }
    const checks = new Map<string, PiStepCheck>();
    for (const source of sources) {
      const check = await piStepStatus(source);
      checks.set(source, { sourceDir: source, ...check });
    }
    const claudeLogin = { loggedIn: claude.loggedIn, configDirectory: claude.configDirectory };
    for (const cell of doctor.cells) {
      cells.push(buildAccountCellRow(cell, caps, checks, claudeLogin));
    }
  }
  return NextResponse.json({
    claude: { ...claude, envCredentials: interactiveEnvCredentials(stepClaudeConfigDir()), consoleProfile: consoleProfileFact() },
    cells,
    doctorError: doctor.error,
  });
}

/** The env-block key each write kind lands in (Q3). */
const WRITE_KIND_KEYS: Record<string, { valueKey: string; baseUrlKey?: string }> = {
  "oauth-token": { valueKey: "CLAUDE_CODE_OAUTH_TOKEN" },
  "api-key": { valueKey: "ANTHROPIC_API_KEY" },
  gateway: { valueKey: "ANTHROPIC_AUTH_TOKEN", baseUrlKey: "ANTHROPIC_BASE_URL" },
};

interface WriteOutcome {
  target: string;
  status: "written" | "refused";
  reason?: string;
}

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "request-denied", message: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "json-required", message: "POST needs a JSON body" }, { status: 415 });
  }
  let body: Record<string, unknown>;
  try {
    body = await req.json() as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "json-invalid", message: "the body is not valid JSON" }, { status: 400 });
  }
  const bad = (message: string) => NextResponse.json({ error: "invalid-request", message, code: "invalid-request" }, { status: 400 });
  const kind = typeof body.kind === "string" ? body.kind : "";
  const shape = WRITE_KIND_KEYS[kind];
  if (!shape) return bad("kind must be one of oauth-token, api-key, gateway");
  // The body is { kind, value, baseUrl? }: the one target is the operator's
  // ~/.claude. A body still naming targets or asking for a copy of the
  // interactive value is refused, never half-honored.
  if ("targets" in body || "useInteractive" in body) {
    return bad("the credential lands in the operator's ~/.claude/settings.json alone: targets and useInteractive are not accepted");
  }
  if (typeof body.value !== "string" || body.value === "") return bad("value is required");
  const value = body.value;
  let baseUrl: string | undefined;
  if (shape.baseUrlKey) {
    if (typeof body.baseUrl !== "string" || body.baseUrl === "") return bad("a gateway credential needs its base URL");
    baseUrl = body.baseUrl;
  }
  const adapter = ensureDefaultHarnesses().find((h) => h.id === "claude");
  const result: WriteOutcome = { target: "interactive", ...(await writeOne(adapter, { kind, value, baseUrl })) };
  // polyforge#259 T4 (owner 2A): a refused target gains a code beside its
  // own words, so the panel can say it in Chinese.
  return NextResponse.json({
    results: [result.status === "written" ? result : { ...result, code: "account-write-refused" }],
  });
}

/** The one gated write, under the step's view of the claude config
 * (stepClaudeEnv(): no CLAUDE_CONFIG_DIR), so the adapter resolves the
 * operator's $HOME/.claude — its settings.json, and ~/.claude.json as the
 * state file the gate's structure probe reads, exactly as claude does for
 * that dir. */
async function writeOne(
  adapter: { write: (concept: "auth", change: Record<string, unknown>, ctx: { env: NodeJS.ProcessEnv }) => Promise<{ status: string; reason?: string; summary?: string }> } | undefined,
  change: Record<string, unknown>,
): Promise<Omit<WriteOutcome, "target">> {
  if (!adapter) return { status: "refused", reason: "the claude adapter is not registered" };
  const outcome = await adapter.write("auth", change, { env: stepClaudeEnv(process.env) });
  if (outcome.status === "written") return { status: "written" };
  return { status: "refused", reason: outcome.reason ?? "the write was refused" };
}
