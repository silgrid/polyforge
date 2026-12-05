// This Mac's account, for the built-in AIHub's administrator (plan-builtin-aihub §2.1, decision D2): the login name and
// the display name, which is the account's full name (`/usr/bin/id -F`, macOS only), else the login name. The SSH
// install passes the display name as install-workstation.sh's --aihub-owner (main/remote-install.ts).
import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { validAihubOwner } from '../shared/workstation-install.ts';

export type MacOwner = { login: string; name: string };

export type MacOwnerDeps = {
  platform?: NodeJS.Platform;
  /** The login name; os.userInfo().username. */
  login?: () => string;
  /** Runs a command and resolves with its stdout; `id -F` runs through it. */
  run?: (file: string, args: readonly string[]) => Promise<string>;
};

function runFile(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: 2000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

/**
 * The account, or undefined when its login name cannot be read or is not a name the installer takes
 * (validAihubOwner). A full name it does not take, or one `id -F` cannot give, falls back to the login name.
 */
export async function macOwner(deps: MacOwnerDeps = {}): Promise<MacOwner | undefined> {
  let login: string;
  try { login = (deps.login ?? (() => userInfo().username))().trim(); } catch { return undefined; }
  if (!validAihubOwner(login)) return undefined;
  if ((deps.platform ?? process.platform) !== 'darwin') return { login, name: login };
  const full = await (deps.run ?? runFile)('/usr/bin/id', ['-F']).then(text => text.trim(), () => '');
  return { login, name: validAihubOwner(full) ? full : login };
}
