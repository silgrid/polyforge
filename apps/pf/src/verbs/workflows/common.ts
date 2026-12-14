import type { FlagSet } from '../../kernel/index.ts';
export { cwdWorkspace } from '@polyforge/workspace';

export function stringFlag(fs: FlagSet, name: string): string {
  return fs.lookup(name)!.value.string();
}

export function onlyFlags(fs: FlagSet, verb: string, ...allowed: string[]): void {
  const bad: string[] = [];
  fs.visit((f) => {
    if (!allowed.includes(f.name)) bad.push('--' + f.name);
  });
  if (bad.length > 0) throw new Error(`${verb}: ${bad.join(', ')} belongs to another \`pf workflows\` subcommand (see \`pf help workflows\`)`);
}
