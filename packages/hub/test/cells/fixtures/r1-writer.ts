import { configFile } from '@polyforge/settings';
import { hubs } from '../../../src/index.ts';

const [file, tag, count] = process.argv.slice(2);
const service = hubs(configFile(file!));
process.stdout.write('ready\n');
for (let i = 0; i < Number(count); i++) {
  await service.add(`${tag}-${i}`, { server: `http://${tag}-${i}.test`, api_key: 'dummy' });
}
process.stdout.write('done\n');
