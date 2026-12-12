import { configFile, ConfigConflict } from '../src/index.ts';

const [, , path, mode] = process.argv;
const file = configFile(path);
const section = mode === 'hub' ? { hub: 'demo' } : 'host';
const { cas } = file.read(section);
process.once('message', async () => {
  const writing = mode === 'hub'
    ? file.update({ hub: 'demo' }, { server: 'https://demo.invalid', user_id: 'sample', api_key: 'dummy' }, { cas })
    : file.update('host', { [mode === 'jobs' ? 'max_jobs' : 'max_tasks']: 4 }, { cas });
  process.send!('attempted');
  try {
    await writing;
  } catch (error) {
    if (!(error instanceof ConfigConflict)) throw error;
    process.exitCode = 2;
  }
});
process.send!('ready');
