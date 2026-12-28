import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function writeProjectSettings(configPath: string, hub: string, project: string, settings: object | string): string {
  const path = join(dirname(configPath), 'projects', hub, `${project}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof settings === 'string' ? settings : JSON.stringify(settings));
  return path;
}
