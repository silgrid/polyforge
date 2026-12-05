// The account-row wire types (polyforge#142, 85a2): client-safe, shared by
// the doctor wrapper (lib/polyforge-doctor.ts), the account route and the
// row model (account-rows.ts). Values never appear in any of them.

/** One harness's doctor facts of one Cell (the daemon's /status?harnesses=1
 * entry, sanitized): set/unset and provenance only. */
export interface DoctorHarnessFacts {
  configRoot?: string;
  credential?: string;
  source?: string;
  sourceKind?: string;
  credentialsFile?: string;
  settingsEnv?: Record<string, string>;
}

/** One Cell's doctor facts: the harnesses entries plus the Cell's
 * execution-plane reason, or the probe error when the daemon did not
 * answer. */
export interface DoctorCellFacts {
  profile: string;
  executionDisabled?: string;
  probeError?: string;
  source?: string;
  sourceKind?: string;
  harnesses?: Record<string, DoctorHarnessFacts>;
}

/** The capability slice the Cell rows need. */
export interface HarnessCapabilityFacts {
  id: string;
  credentialsFollowConfigRoot: boolean;
}

/** The operator's claude login as the account route's `claude auth
 * status` read it — run as a daemon claude step would (polyforge#292): the
 * logged-in fact (null when the status was unavailable) and the config dir
 * claude answered for. */
export interface OperatorClaudeLogin {
  loggedIn: boolean | null;
  configDirectory: string | null;
}

/** One pi step-status check of a model-credential source dir. */
export interface PiStepCheck {
  sourceDir: string;
  status: "ready" | "not_ready" | "unknown";
  authType: string | null;
  reason: string | null;
}

/** One harness's row of one Cell. */
export interface AccountHarnessRow {
  id: string;
  configRoot: string | null;
  credential: "set" | "unset" | null;
  status: "ready" | "not_ready" | "unknown";
  authType: string | null;
  checkReason: string | null;
  source: string | null;
  sourceKind: string | null;
  credentialsFollow: boolean;
  /** The credentials do not follow the config dir (claude on macOS: the
   * OAuth login lives in the Keychain, so the credentials-file fact reads
   * absent while logged in); the steps on this machine share that ~/.claude
   * and use the login all the same (polyforge#292). */
  keychainHint: boolean;
  credentialKinds: { oauthToken: boolean; apiKey: boolean; gateway: boolean } | null;
  credentialsFile: "present" | "absent" | null;
  usable: boolean;
  reason: string | null;
}

/** One Cell's row: every harness the page shows. */
export interface AccountCellRow {
  profile: string;
  executionDisabled: string | null;
  probeError: string | null;
  harnessOrder: string[];
  harnesses: Record<string, AccountHarnessRow>;
}
