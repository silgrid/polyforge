import { readFile } from 'node:fs/promises';
import { procRoot } from '@polyforge/kernel';

export { procListAll, procRoot, procStat, procStillListed, type ProcStat } from '@polyforge/kernel';

export async function procEnviron(pid: number): Promise<string[]> {
  return (await readFile(`${procRoot}/${pid}/environ`, 'utf8')).split('\0');
}
