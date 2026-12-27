// A project's settings on this host: one file per project beside config.toml, projects/<AIHub>/<project>.json.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseProjectSettings, settingsProblems, type ProjectSettings, type SettingsProblems } from '@polyforge/contract';
import { errorText, PfError } from '@polyforge/kernel';
import { writeFileAtomic } from './state-file.ts';
import { ConfigConflict } from './store/config-file.ts';

/** A project's settings file holds a key or a value this host does not know. */
export class InvalidSettings extends PfError {
  readonly file: string;
  readonly problems: SettingsProblems;
  constructor(cause: unknown, file: string, { unknown, invalid }: SettingsProblems) {
    super('DAEMON-414', `项目设置不合法：${errorText(cause)}（${file}）`);
    this.file = file;
    this.problems = { unknown, ...(invalid !== undefined && { invalid }) };
  }
}

/** The file as it stands, unchecked, and the revision a save replaces; no file reads as `{}`. The one reader of the file. */
export function readProjectSettings(configPath: string, hub: string, project: string) {
  const file = join(dirname(configPath), 'projects', hub, `${project}.json`);
  let text: string | undefined;
  try {
    try { text = readFileSync(file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const settings: unknown = text === undefined ? {} : JSON.parse(text);
    return { file, settings, settings_rev: createHash('sha256').update(text ?? '').digest('hex') };
  } catch (error) { throw new PfError('DAEMON-414', `项目设置读不出来：${errorText(error)}（${file}）`); }
}

/** The settings this host runs the project with. */
export function projectSettings(configPath: string, hub: string, project: string): ProjectSettings {
  const { file, settings } = readProjectSettings(configPath, hub, project);
  try { return parseProjectSettings(settings); }
  catch (error) { throw new InvalidSettings(error, file, settingsProblems(settings)); }
}

/** Replaces the file whose revision is still `expected`. */
export function saveProjectSettings(configPath: string, hub: string, project: string, settings: ProjectSettings, expected: string) {
  const { file, settings_rev } = readProjectSettings(configPath, hub, project);
  if (settings_rev !== expected) throw new ConfigConflict();
  writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`);
  return readProjectSettings(configPath, hub, project);
}
