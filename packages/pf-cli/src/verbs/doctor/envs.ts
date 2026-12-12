// envs.ts — `pf doctor`'s "environment declarations" row: every `.polyforge/envs/<name>.json` in the working tree of a
// mapped workspace's .repo/<name> clone, judged by pf-core's checkEnvDecl (the rule the hand-off gate applies). A
// refused declaration fails the row, an address-shaped literal warns; the messages never repeat the literal they found.
// Reads files only: no command runs and nothing is deployed.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRepoClone, repoCloneDir, ReposDir } from '../../../../workspace/src/index.ts';
import { checkEnvDecl, EnvDeclDir, EnvDeclMaxBytes, envNameOf } from '@polyforge/pf-core/workflow';
import { isNotExist } from '@polyforge/pf-core/gostd';
import { errorText } from '@polyforge/kernel';
import { readDir } from './gofs.ts';
import type { DoctorRun } from './ladder.ts';
import { capRows, docChEnvs, row, type DoctorCheck, type DoctorCheckItem, type Row } from './report.ts';

export function envDeclsCheck(r: DoctorRun): Row {
  return row(envDeclsRow(r.present));
}

/** The row over the .repo clones of workspaces. */
export function envDeclsRow(workspaces: readonly string[]): DoctorCheck {
  const refused: string[] = [];
  const warned: string[] = [];
  const sound: string[] = [];
  const items: DoctorCheckItem[] = [];
  for (const ws of workspaces) {
    let clones;
    try {
      clones = readDir(join(ws, ReposDir));
    } catch {
      continue;
    }
    for (const c of clones) {
      const clone = repoCloneDir(ws, c.name);
      if (!c.isDir || !isRepoClone(clone)) continue;
      const dir = join(clone, EnvDeclDir);
      let files;
      try {
        files = readDir(dir);
      } catch (e) {
        if (!isNotExist(e)) refused.push(`\`${c.name}\` (${ws}): ${EnvDeclDir}/ cannot be read: ${errorText(e)}`);
        continue;
      }
      for (const f of files) {
        if (!f.name.endsWith('.json')) continue;
        const subject = `${c.name} (${ws})`;
        const who = `\`${c.name}\` (${ws}) ${EnvDeclDir}/${f.name}`;
        const named = envNameOf(f.name);
        const name = 'name' in named ? named.name : f.name;
        const problems: string[] = 'problem' in named ? [named.problem] : [];
        let warnings: string[] = [];
        let text = '';
        try {
          if (!f.isFile) throw new Error('not a regular file');
          const buf = readFileSync(join(dir, f.name));
          if (buf.length > EnvDeclMaxBytes) throw new Error(`larger than ${EnvDeclMaxBytes} bytes`);
          text = buf.toString('utf8');
        } catch (e) {
          problems.push(`cannot be read: ${errorText(e)}`);
        }
        if (problems.length === 0 || text !== '') {
          const got = checkEnvDecl(text);
          problems.push(...got.problems);
          warnings = got.warnings;
        }
        if (problems.length > 0) {
          refused.push(`${who}: ${problems.join('; ')}`);
          items.push({ subject, name, status: 'fail', detail: problems.join('; ') });
        } else if (warnings.length > 0) {
          warned.push(`${who}: ${warnings.join('; ')}`);
          items.push({ subject, name, status: 'warn', detail: warnings.join('; ') });
        } else {
          sound.push(`\`${c.name}\` (${ws}): ${name}`);
          items.push({ subject, name, status: 'pass' });
        }
      }
    }
  }
  const c: DoctorCheck = { name: docChEnvs, status: 'pass', detail: '' };
  const tail = sound.length > 0 ? '; sound: ' + capRows(sound).join(', ') : '';
  if (refused.length > 0) {
    c.status = 'fail';
    c.detail = 'refused (fix the file; nothing deploys an environment whose declaration is refused): ' + capRows(refused).join('; ');
    if (warned.length > 0) c.detail += '; also: ' + capRows(warned).join('; ');
    c.detail += tail;
  } else if (warned.length > 0) {
    c.status = 'warn';
    c.detail = 'address-shaped literals (a public repository leaks them): ' + capRows(warned).join('; ') + tail;
  } else if (sound.length === 0) {
    c.detail = `no mapped repo declares an environment (${EnvDeclDir}/<name>.json)`;
  } else {
    c.detail = 'every declaration reads as pf-env/1: ' + capRows(sound).join(', ');
  }
  if (items.length > 0) c.items = items;
  return c;
}
