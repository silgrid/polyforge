import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, copyFileSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function configure(env, hub, user, pf) {
  const dir = join(env.HOME, '.config/polyforge');
  const file = join(dir, 'cli.toml');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `server = "${hub.url}"\nuser_id = "${user}"\n[workspace.${JSON.stringify(env.HOME)}]\nprojects = ["scenario"]\n`, { mode: 0o600 });
  // Only the configuration writer consumes the private test Hub's bootstrap input.
  const stdin = openSync(hub.keyFile, 'r');
  try {
    const result = spawnSync(pf, ['config', 'set', 'api_key'], { env, cwd: env.HOME, stdio: [stdin, 'ignore', 'ignore'] });
    if (result.status !== 0) throw Error(`test Hub configuration refused (${result.status})`);
  } finally { closeSync(stdin); }
  return file;
}

export function programs(home, fakepi, { root, redOn }) {
  const bin = join(home, 'bin');
  const plans = join(home, 'plans');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(plans, 'dispatch.json'), JSON.stringify({ root, redOn }));
  function launcher(name, ...args) {
    const file = join(bin, name);
    const command = [process.execPath, '--conditions=source', ...args].map(a => `'${a.replaceAll("'", "'\\''")}'`).join(' ');
    writeFileSync(file, `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700 });
    return file;
  }
  const pf = launcher('pf', join(import.meta.dirname, 'cli.mjs'));
  copyFileSync(pf, join(dirname(fakepi), 'pf'));
  const step = launcher('step', join(import.meta.dirname, 'step.mjs'), fakepi, home);
  const pi = launcher('pi', join(import.meta.dirname, 'pi.mjs'), home);
  const gh = launcher('gh', join(import.meta.dirname, 'pulls.mjs'), home);
  return { pf, step, pi, gh };
}

export async function supervise(worker, env, input, interrupt = [], stop) {
  const { path, tickets, events } = input;
  let responses = 0;
  for (const point of [...interrupt, undefined]) {
    const child = fork(worker, { env, cwd: env.HOME, execArgv: ['--conditions=source'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 1800000, killSignal: 'SIGKILL' });
    const closed = once(child, 'close');
    const terminate = () => child.kill('SIGKILL');
    stop?.addEventListener('abort', terminate, { once: true });
    let error, reached, complete;
    child.on('message', message => {
      if (message.error) error = message.error;
      if (message.event) events.push(message.event);
      if (message.ticket) {
        const { wi, field, row } = message.ticket;
        tickets[wi][field].push(row);
      }
      if (message.turn) responses++;
      if (message.complete) complete = true;
      if (point && message.point === point && child.kill('SIGKILL')) reached = message.seq;
    });
    child.send({ ...input, path: undefined, events: undefined, point, restarting: events.some(e => e.signal === 'SIGKILL') });
    const [code, signal] = await closed.finally(() => stop?.removeEventListener('abort', terminate));
    stop?.throwIfAborted();
    writeFileSync(join(path, 'observations.json'), JSON.stringify({ tickets, responses, code, signal }, null, 2));
    if (error) throw Error(error);
    if (point && reached && signal === 'SIGKILL') events.push({ point, seq: reached, signal });
    else if (point || code !== 0 || !complete) throw Error(`Station stopped before ${point ?? 'completion'} (${signal ?? code})`);
  }
  return responses;
}

export async function startStation({ workspace: home, repo, env, hub, tickets, fakepi, events, path, redOn, user }) {
  if (!process.env.SC_RELAY) throw Error('No isolated Pi transport');
  const root = join(home, 'data/cells/default/capsules');
  const binaries = programs(home, fakepi, { root, redOn });
  for (const [wi, ticket] of Object.entries(tickets)) {
    ticket.dir = join(root, ticket.id);
    copyFileSync(join(home, 'plans', `${wi}.json`), join(home, 'plans', `${ticket.id}.json`));
  }
  const isolated = { ...env, SC_RELAY: process.env.SC_RELAY, PF_STATION_PI: binaries.pi,
    PF_DAEMON_SOCKET: join(home, 'station.sock'), PATH: `${home}/bin:${env.PATH}` };
  const configFile = configure(isolated, hub, user, binaries.pf);
  const worker = join(import.meta.dirname, 'worker.mjs');
  const stop = new AbortController();
  return {
    run({ answer, interrupt }) {
      return supervise(worker, isolated, { repo, root, tickets, events, path, binaries, answer, user, configFile }, interrupt, stop.signal);
    },
    stop() { stop.abort(); },
  };
}
