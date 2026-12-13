import { once } from 'node:events';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { observe } from './observe.mjs';

const home = process.env.HOME;
const send = message => process.send(message);
const input = (await once(process, 'message'))[0];
const { binaries, user, tickets, restarting, configFile } = input;
let phase = 'loading production station';

async function main() {
  const { production } = await import('../../../apps/station/src/production.ts');
  const { parseEngineArgs } = await import('../../../apps/station/src/engine/index.ts');
  const { readConfig } = await import('@polyforge/settings/service');
  phase = 'configuring isolated Hub';
  const config = readConfig({ PF_STATION_PASSWORD: crypto.randomUUID(), PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(home, 'station'), PF_STATION_WORKSPACE: home, PF_STATION_PF: binaries.pf });
  const launch = parseEngineArgs(['--config', configFile, '--socket', process.env.PF_DAEMON_SOCKET,
    '--data-dir', join(home, 'data'), '--workflows-dir', join(import.meta.dirname, '../../../workflows'),
    '--pi-bin', binaries.step, '--max-concurrent-jobs', '2', '--machine-id', 'scenario']);
  const end = Promise.withResolvers();
  let observer;
  phase = 'opening isolated station';
  let issue;
  const station = production(config, launch, { env: process.env, home, cwd: home, log(line) {
    if (line.includes('No available project model')) issue = 'Pi unavailable';
    if (line.includes('Pi RPC')) issue = 'Pi RPC startup or session failed';
    if (line.includes('pf daemon:')) issue = 'station engine startup failed';
  } });
  let barrier;
  const { sessions } = station.services;
  const turn = sessions.turn.bind(sessions);
  let timer;
  function expectWake() {
    clearTimeout(timer);
    timer = setTimeout(() => end.reject(Error(issue ?? 'no session turn within wake deadline')), 120000);
  }
  sessions.turn = async (...args) => {
    clearTimeout(timer);
    phase = 'Pi butler session turn';
    try {
      const result = await turn(...args);
      send({ turn: true });
      phase = 'waiting for next wake';
      if (await observer.afterTurn()) end.resolve();
      else expectWake();
      return result;
    } catch (error) { end.reject(error); throw error; }
  };
  try {
    await station.start();
    const engine = station.engine();
    if (!engine) throw Error(issue ?? 'engine unavailable');
    if (!station.services.hub('default').projects.rows.has('scenario')) throw Error('no project driver');
    async function post(path, body) {
      const response = await engine.router.dispatch({ method: 'POST', path, body: Buffer.from(JSON.stringify(body)) },
        { kind: 'user', profile: 'default' });
      if (response.status < 200 || response.status >= 300) throw Error(`${path} refused (${response.status})`);
    }
    observer = observe(station.services, input, send, (id, reply) => post('/msg/ack', { id, reply, project: 'scenario' }));
    if (input.point === 'merge') {
      process.env.SC_MERGE = join(home, 'merging.sock');
      barrier = createServer({ allowHalfOpen: true }, socket => {
        let wi = '';
        socket.on('data', data => { wi += data; });
        socket.once('end', () => observer.interrupt(wi));
      }).listen(process.env.SC_MERGE);
      await once(barrier, 'listening');
    }
    if (!restarting) {
      phase = 'submitting ready ticket';
      for (const { id } of Object.values(tickets)) {
        await post(`/jobs/${id}/claim`, { priority: 'normal', origin: { owner: user } });
      }
    }
    phase = 'waiting for first Pi wake';
    expectWake();
    await end.promise;
  } finally {
    clearTimeout(timer);
    barrier?.close();
    await station.close();
  }
}

try {
  await main();
  send({ complete: true });
} catch (error) {
  const failure = String(error.message);
  const known = ['engine unavailable', 'no project driver', 'station engine startup failed', 'Pi unavailable',
    'Pi RPC startup or session failed', 'no session turn within wake deadline'];
  const detail = error.code === 'ERR_MODULE_NOT_FOUND' || known.includes(failure) || phase === 'submitting ready ticket'
    ? failure : error.code || error.name;
  send({ error: `${phase}: ${detail}` });
  process.exitCode = 1;
} finally { process.disconnect(); }
