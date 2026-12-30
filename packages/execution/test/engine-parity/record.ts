import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { perform, plays } from './play.ts';

const out = process.argv[2] ?? import.meta.dirname;
await Promise.all(Object.keys(plays).map(async name => {
  const rows = await perform(name);
  writeFileSync(join(out, `${name}.json`), `[\n${rows.map(row => JSON.stringify(row)).join(',\n')}\n]\n`);
}));
