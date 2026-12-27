import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Writes one project's settings file as a hand edit does: an object as JSON, a string as its bytes. Returns its path. */
export function writeProjectSettings(configPath: string, hub: string, project: string, settings: object | string): string {
  const path = join(dirname(configPath), 'projects', hub, `${project}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof settings === 'string' ? settings : JSON.stringify(settings));
  return path;
}
