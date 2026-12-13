import { withWriteLock } from '@polyforge/kernel';
import { configFile, ConfigConflict } from '@polyforge/settings';

const [mode, file, n] = process.argv.slice(2);

if (mode === 'hold') {
  await withWriteLock(file!, () => {
    process.stdout.write('held\n');
    return new Promise<void>(() => {
      setInterval(() => {}, 60_000);
    });
  });
} else if (mode === 'count') {
  const config = configFile(file!);
  for (let i = 0; i < Number(n);) {
    const { value, cas } = config.read('host');
    try {
      await config.update('host', { max_jobs: (value.max_jobs ?? 0) + 1 }, { cas });
      i++;
    } catch (e) {
      if (!(e instanceof ConfigConflict)) throw e;
    }
  }
  process.stdout.write('done\n');
} else if (mode === 'sleep') {
  process.stdout.write('up\n');
  setInterval(() => {}, 60_000);
} else {
  process.stderr.write(`lockchild: unknown mode ${mode}\n`);
  process.exit(2);
}
