// Shared internal Antigravity types, minimum version and managed environment switches. Pure, isomorphic values: the
// host installer and the session harness both import them without depending on each other.

/** The minimum release of the internally tested Antigravity command; it is not a public candidate yet. */
export const minimumAgyVersion = '1.5.31';

/** The internal port the host's controlled installer satisfies; session never imports host. */
export type AgyInstallInput = {
  home: string; workspace: string; signal: AbortSignal; currentVersion?: string;
  registeredWorkspaces?: () => readonly string[];
  progress?: (received: number, total?: number) => void;
};
export type AgyInstallResult = { version: string; changed: boolean };
export type AgyInstaller = {
  /** Whether the command at `command` is a link this installer created. */
  owns(command: string): boolean;
  /** Installs or updates the selected package; `currentVersion` makes an unchanged release a no-op. */
  install(input: AgyInstallInput): Promise<AgyInstallResult>;
};

// Antigravity's managed command environment. The daemon allow-list is deliberately unchanged: these two switches are
// explicit additions on every managed agy launch (interactive sessions and the butler, steps, tasks, login/status/logout,
// version probes and the model catalog), never inherited merely because the daemon has them. Antigravity keeps its
// login in files under the shared HOME, so interactive sessions, the butler, steps and tasks all see the same login and
// no token is copied; the same HOME also means its global instructions, plugins, hooks and skills are visible to runs,
// including steps, unless a future release provides a narrower isolation.
export const agyManagedEnv: Readonly<Record<string, string>> = Object.freeze({
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  AGY_CLI_DISABLE_AUTO_UPDATE: '1',
});

/** Appends the managed agy switches last so an inherited or caller value cannot turn them off. */
export function withAgyEnv<T extends Record<string, string | undefined>>(env: T): T & Readonly<Record<string, string>> {
  return { ...env, ...agyManagedEnv };
}

/**
 * The environment of a directly started managed agy command (login/status/logout, version probe, model catalog):
 * removes the station passwords, then appends agyManagedEnv last.
 */
export function agyCommandEnv(base: Readonly<Record<string, string | undefined>> = {},
  additions: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env: Record<string, string | undefined> = { ...base };
  for (const name of ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'CLAUDECODE']) delete env[name];
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...env, ...additions })) {
    if (value !== undefined) out[name] = value;
  }
  return Object.assign(out, agyManagedEnv);
}
