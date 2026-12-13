import { readFileSync } from 'node:fs';
import { byteText, pathBytes, codeOf, fileError, readMode, write } from '@polyforge/kernel';
import { withConfigWriter } from '@polyforge/settings';
import { pathFor, loadWorkspaceYAMLBytes } from './wsyaml.ts';

// CAS and strict validation must happen inside the same lock as the rename.
export function editWorkspaceYAMLFile(
  ws: string,
  apply: (text: string) => string,
  opts: { check?: (current: string, exists: boolean) => void } = {},
): Promise<void> {
  const path = pathFor(ws);
  return withConfigWriter(path, () => {
    let text = '';
    let exists = true;
    try {
      text = byteText(readFileSync(pathBytes(path)));
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') throw new Error(`workspace ${path}: ${fileError('open', path, err).message}`);
      exists = false;
    }
    opts.check?.(text, exists);
    const final = apply(text);
    loadWorkspaceYAMLBytes(final, path);
    try {
      write(path, Buffer.from(pathBytes(final)), readMode(path) ?? 0o644);
    } catch (err) {
      throw new Error(`workspace: write ${path}: ${(err as Error).message}`);
    }
  }, 'workspace');
}
