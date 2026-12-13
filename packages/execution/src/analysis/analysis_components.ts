import { readFile, lstat } from 'node:fs/promises';
import { declarations } from '../tools/scope.ts';
import { join } from 'node:path';
import type { api } from '../../../contract/index.ts';
import { repoCloneDir } from '@polyforge/workspace';
import type { AnalysisFace } from './face.ts';

export async function isRepoCloneAsync(dir: string): Promise<boolean> {
  try {
    const fi = await lstat(join(dir, '.git'));
    return fi.isDirectory() || fi.isFile();
  } catch {
    return false;
  }
}

/**
 * Go analysisComponentsSection: the prompt section carrying the ticket repositories' component division — the tool's
 * report under a one-line intro, or for every repository it could not be computed for one fallback line naming why;
 * "" when the ticket names no repository at all. Never fails, never blocks the dispatch.
 */
export async function analysisComponentsSection(face: AnalysisFace, item: api.WorkItem, ws: string): Promise<string> {
  const names = (await face.ports.claimRepoNames(item.id, item.project)) ?? [];
  if (names.length === 0) return '';
  const clones: string[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const dir = repoCloneDir(ws, name);
    if (await isRepoCloneAsync(dir)) clones.push(dir);
    else missing.push(name);
  }
  let b = '';
  if (missing.length > 0) b += `组件划分：仓库 ${missing.join('、')} 在工作区没有 clone——组件数按顶层目录的模块数。\n`;
  if (clones.length === 0) return b;
  for (const clone of clones) {
    try {
      const conf = declarations(await readFile(join(clone, '.polyforge', 'verify-scope.conf'), 'utf8'));
      const lines = conf.all('component').map(row => {
        const [name, ...paths] = row.split('|');
        if (!name || !paths.length) throw new Error('Invalid component');
        return `component ${name}  [${paths.join(', ')}]  declared`;
      });
      if (!lines.length) throw new Error('No components');
      if (conf.one('epic_units')) lines.push(`epic_units ${conf.one('epic_units')} (declared)`);
      b += `各仓库组件划分（${clone}）：\n${lines.join('\n')}\n`;
    } catch {
      b += `组件划分未附带（${clone}）——组件数按顶层目录的模块数。\n`;
    }
  }
  return b;
}
