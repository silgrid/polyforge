// r1-writer.ts — the other process of the R1 test (polyforge#286 dev.29 E5): a CLI-side writer of one Cell file.
// argv: <file> <tag> <count>. Appends `# <tag> <i>` count times, each one read-modify-write through pf-core's
// editConfigFile (the F16 cross-process lock), then prints "done". It prints "ready" first.
import { editConfigFile } from '../../../../settings/src/index.ts';

const [file, tag, count] = process.argv.slice(2);
process.stdout.write('ready\n'); // the test starts its own writer on this line: the two loops overlap
for (let i = 0; i < Number(count); i++) {
  await editConfigFile(file!, (text) => text + `# ${tag} ${i}\n`);
}
process.stdout.write('done\n');
