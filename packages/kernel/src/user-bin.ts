import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

// The owner's own tools live in ~/.local (HOME is on the state volume, so they survive a container rebuild): a
// terminal, a session agent and a step find them first. The station never installs a toolchain there itself.

/** Where Homebrew links its commands on an Apple silicon Mac: a Mac host looks there after `~/.local/bin`. */
export const homebrewBin = '/opt/homebrew/bin';

/** `env` with `$HOME/.local/bin` first on PATH, once. */
export function withUserBin(env: NodeJS.ProcessEnv, home = env.HOME || homedir()): NodeJS.ProcessEnv {
  const bin = join(home, '.local', 'bin');
  const rest = (env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(delimiter).filter(entry => entry && entry !== bin);
  return { ...env, PATH: [bin, ...rest].join(delimiter) };
}
