import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';

export type Mount = { Source: string; Destination: string };
export type SelfMounts = () => Promise<Mount[] | undefined>;

export const selfMounts: SelfMounts = async () => {
  if (!existsSync('/.dockerenv')) return undefined;
  const { stdout } = await promisify(execFile)('docker', ['inspect', '--type', 'container', '--format', '{{json .Mounts}}', hostname()], { timeout: 10_000 });
  return JSON.parse(stdout);
};

export async function dockerPath(dir: string, mounts: SelfMounts): Promise<string> {
  const own = await mounts();
  if (!own) return dir;
  const real = await realpath(dir);
  const [mount] = own.filter(m => real === m.Destination || real.startsWith(join(m.Destination, '/')))
    .sort((a, b) => b.Destination.length - a.Destination.length);
  if (!mount?.Source) throw new Error(`${real} has no path on the Docker machine: no mount of this container carries it from there`);
  return join(mount.Source, relative(mount.Destination, real));
}
