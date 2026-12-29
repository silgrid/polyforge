import { readFileSync } from 'node:fs';
import { browserReds } from './rerun.mjs';

const reds = browserReds(readFileSync(process.argv[2], 'utf8'));
if (!reds) process.exit(1);
for (const { at } of reds) console.log(at.replace(/:\d+:\d+$/, ''));
