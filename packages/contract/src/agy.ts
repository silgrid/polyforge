// The host installer and the session harness both import these without depending on each other.

export const minimumAgyVersion = '1.6.1';

/** The port the host's installer satisfies; session never imports host. */
export type AgyInstallInput = {
  home: string; workspace: string; signal: AbortSignal; currentVersion?: string;
  registeredWorkspaces?: () => readonly string[];
  progress?: (received: number, total?: number) => void;
};
export type AgyInstallResult = { version: string; changed: boolean };
export type AgyInstaller = {
  /** Whether the command at `command` is a link this installer created. */
  owns(command: string): boolean;
  /** `currentVersion` makes an unchanged release a no-op. */
  install(input: AgyInstallInput): Promise<AgyInstallResult>;
};

// Added on every managed agy launch (sessions, the butler, steps, tasks, login, version probes, the model catalog),
// never inherited merely because the daemon has them. Antigravity keeps its login in files under the shared HOME, so
// every run sees the same logins and no token is copied; the global instructions, plugins, hooks and skills there are
// visible to steps too.
export const agyManagedEnv: Readonly<Record<string, string>> = Object.freeze({
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  AGY_CLI_DISABLE_AUTO_UPDATE: '1',
});

/** Appends the managed agy switches last so an inherited or caller value cannot turn them off. */
export function withAgyEnv<T extends Record<string, string | undefined>>(env: T): T & Readonly<Record<string, string>> {
  return { ...env, ...agyManagedEnv };
}

/**
 * For a directly started command (login/status/logout, version probe, model catalog): without the station passwords.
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
