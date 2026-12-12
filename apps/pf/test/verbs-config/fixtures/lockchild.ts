// lockchild.ts — a writer process for the writer-lock tests (polyforge#286 dev.29 C4).
//
//   node --conditions=source lockchild.ts hold  <file>          take <file>'s writer lock, print "held", wait to be killed
//   node --conditions=source lockchild.ts count <file> <n>      bump the counter (user_id = "<k>") of the cli.toml at <file> n times,
//                                                               each a read-modify-write through editConfigFile
//   node --conditions=source lockchild.ts sleep                 print "up", wait to be killed (a live stranger pid)

import { withWriteLock } from '@polyforge/kernel';
import { editConfigFile } from '../../../../../packages/settings/src/index.ts';

const [mode, file, n] = process.argv.slice(2);

/** The cli.toml text with its counter bumped by one. */
export function bump(text: string): string {
  const m = /^user_id = "(\d+)"$/m.exec(text);
  if (m === null) return text + 'user_id = "1"\n';
  return text.replace(m[0], `user_id = "${Number(m[1]) + 1}"`);
}

if (mode === 'hold') {
  await withWriteLock(file!, () => {
    process.stdout.write('held\n');
    return new Promise<void>(() => {
      setInterval(() => {}, 60_000);
    });
  });
} else if (mode === 'count') {
  for (let i = 0; i < Number(n); i++) await editConfigFile(file!, bump);
  process.stdout.write('done\n');
} else if (mode === 'sleep') {
  process.stdout.write('up\n');
  setInterval(() => {}, 60_000);
} else {
  process.stderr.write(`lockchild: unknown mode ${mode}\n`);
  process.exit(2);
}
