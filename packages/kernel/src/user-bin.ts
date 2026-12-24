import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

// The owner's own tools live in ~/.local (HOME is on the state volume, so they survive a container rebuild): a
// terminal, a session agent and a step find them first. The station never installs a toolchain there itself.

/** Where Homebrew links its commands on an Apple silicon Mac. */
export const homebrewBin = '/opt/homebrew/bin';

/** `path` on a Mac with Homebrew's commands after `~/.local/bin`, once; on another platform as it is. */
export function withHomebrewBin(path: string, home = homedir(), platform = process.platform): string {
  const entries = path.split(delimiter);
  if (platform !== 'darwin' || entries.includes(homebrewBin)) return path;
  return entries.toSpliced(entries.indexOf(join(home, '.local', 'bin')) + 1, 0, homebrewBin).join(delimiter);
}

/** `env` with `$HOME/.local/bin` first on PATH, once. */
export function withUserBin(env: NodeJS.ProcessEnv, home = env.HOME || homedir()): NodeJS.ProcessEnv {
  const bin = join(home, '.local', 'bin');
  const rest = (env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(delimiter).filter(entry => entry && entry !== bin);
  return { ...env, PATH: [bin, ...rest].join(delimiter) };
}
