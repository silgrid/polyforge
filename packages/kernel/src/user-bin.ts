import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const homebrewBin = '/opt/homebrew/bin';

export function withHomebrewBin(path: string, home = homedir(), platform = process.platform): string {
  const entries = path.split(delimiter);
  if (platform !== 'darwin' || entries.includes(homebrewBin)) return path;
  return entries.toSpliced(entries.indexOf(join(home, '.local', 'bin')) + 1, 0, homebrewBin).join(delimiter);
}

export function withUserBin(env: NodeJS.ProcessEnv, home = env.HOME || homedir()): NodeJS.ProcessEnv {
  const bin = join(home, '.local', 'bin');
  const rest = (env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(delimiter).filter(entry => entry && entry !== bin);
  return { ...env, PATH: [bin, ...rest].join(delimiter) };
}
