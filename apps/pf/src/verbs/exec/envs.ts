import { socket as routes } from '@polyforge/contract';
// envs.ts — `pf ops envs`: the routed Cell's declared environments (the station's /ops/envs routes). set and
// credential set write this host's values for one environment; deploy runs its deploy and health on this host.
// A credential's value is read from stdin only (a no-echo prompt on a terminal), never from argv, so it stays out of
// the shell history and the process list. Reach: the operator's pf; a step or task agent is refused by the station.

import type { CliContext } from '../../kernel/context.ts';
import { ExitStatus } from '../../kernel/command.ts';
import { readOneLine, readSecretLine, termiosOK } from '../../kernel/tty.ts';
import { readStdin } from '../../shared/input.ts';
import { stationClient } from '@polyforge/execution';
import { finish } from '../../render/index.ts';

export const envsUsage =
  'pf ops envs [list] [--project <p>]                 # the environments the project\'s repositories declare (.polyforge/envs/) and which of their variables and credentials this host holds\n' +
  'pf ops envs show <env> [--project <p>]             # one environment: its commands, its values (set or missing, never shown) and this host\'s last deploy\n' +
  'pf ops envs set <env> NAME=VALUE [--project <p>]   # this host\'s value of a variable (NAME= removes it)\n' +
  'pf ops envs credential set <env> NAME [--project <p>]  # this host\'s value of a credential, read from stdin (a no-echo prompt on a terminal; empty removes it)\n' +
  'pf ops envs deploy <env> [--commit <c>] [--wi <wi>] [--project <p>]  # deploy a personal environment on this host now (default: the default branch\'s head); --wi records the outcome on the work item';

interface Named {
  name: string;
  purpose: string;
  set: boolean;
}
interface Last {
  result: string;
  commit: string;
  detail: string;
  ended_at: string;
  started_at: string;
  log: string;
}
interface Row {
  name: string;
  repo: string;
  kind: string;
  problems: string[];
  warnings: string[];
  vars: Named[];
  credentials: Named[];
  last: Last | null;
  deploy?: string;
  health?: string;
}

const text = (raw: Uint8Array): unknown => JSON.parse(Buffer.from(raw).toString('utf8'));

// An environment's deploy and health commands are each bounded at 1440 minutes by their declaration; the request
// allows both plus a 15-minute margin, since the engine answers when both ended.
const DeployTimeoutMs = (2 * 1440 + 15) * 60_000;

function lastLine(l: Last | null): string {
  if (l === null) return 'never deployed on this host';
  return `last ${l.result} ${l.commit.slice(0, 12)} at ${l.ended_at || l.started_at}${l.detail ? ': ' + l.detail : ''}`;
}

function rowText(r: Row, detail: boolean): string {
  let b = `${r.name.padEnd(20)} ${(r.kind || 'refused').padEnd(11)} ${r.repo.padEnd(16)} ${lastLine(r.last)}\n`;
  const pad = ''.padEnd(21);
  if (detail) {
    if (r.deploy) b += `${pad}deploy: ${r.deploy}\n`;
    if (r.health) b += `${pad}health: ${r.health}\n`;
    if (r.last?.log) b += `${pad}log: ${r.last.log}\n`;
  }
  for (const [what, list] of [['variable', r.vars], ['credential', r.credentials]] as const) {
    for (const v of list) b += `${pad}${what} ${v.name} ${v.set ? 'set' : 'MISSING'}${detail ? ' — ' + v.purpose : ''}\n`;
  }
  for (const p of r.problems) b += `${pad}refused: ${p}\n`;
  for (const w of r.warnings) b += `${pad}warning: ${w}\n`;
  return b;
}

/** A credential's value: a no-echo line on a terminal, else all of stdin less one trailing newline. */
function readCredential(cli: CliContext): string {
  const fd = cli.stdin.fd;
  if (fd !== undefined && termiosOK(fd)) return readSecretLine(fd, cli.stderr);
  if (fd !== undefined) return readOneLine(fd);
  return readStdin(cli).toString('utf8').replace(/\r?\n$/, '');
}

/** opsEnvs: the subcommand (args: what follows `envs`). */
export async function opsEnvs(cli: CliContext, args: string[]): Promise<void> {
  const flags: Record<string, string> = { project: '', commit: '', wi: '' };
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const m = /^--?(project|commit|wi)(?:=(.*))?$/.exec(a);
    if (m === null) {
      pos.push(a);
      continue;
    }
    const v = m[2] ?? args[++i] ?? '';
    if (v === '') throw new Error(`ops envs: --${m[1]} needs a value`);
    flags[m[1]!] = v;
  }
  const project = flags.project!;
  cli.bindProject(project);
  if (flags.wi) cli.bindRef(flags.wi);
  const action = pos[0] ?? 'list';
  const engine = action === 'deploy' ? await cli.engine(DeployTimeoutMs) : await cli.engine();
  const only = (what: string, ...names: string[]): void => {
    for (const n of names) if (flags[n] !== '') throw new Error(`ops envs ${what}: takes no --${n}`);
  };
  switch (action) {
    case 'list': {
      only('list', 'commit', 'wi');
      if (pos.length > 1) throw new Error('ops envs list: takes no argument');
      const raw = await stationClient(engine)(routes.getOpsEnvs, { query: project !== '' ? `project=${encodeURIComponent(project)}` : '' });
      finish(cli, raw, () => {
        const v = text(raw) as { project: string; envs: Row[] };
        cli.stdout.write(v.envs.length === 0 ? `no environment declared in ${v.project}\n` : v.envs.map((r) => rowText(r, false)).join(''));
      });
      return;
    }
    case 'show': {
      only('show', 'commit', 'wi');
      if (pos.length !== 2) throw new Error('ops envs show: name one environment');
      const q = `env=${encodeURIComponent(pos[1]!)}${project !== '' ? `&project=${encodeURIComponent(project)}` : ''}`;
      const raw = await stationClient(engine)(routes.getOpsEnvsShow, { query: q });
      finish(cli, raw, () => cli.stdout.write(rowText((text(raw) as { env: Row }).env, true)));
      return;
    }
    case 'set': {
      only('set', 'commit', 'wi');
      const eq = pos[2]?.indexOf('=') ?? -1;
      if (pos.length !== 3 || eq < 1) throw new Error('ops envs set: want <env> NAME=VALUE');
      const body = { env: pos[1]!, name: pos[2]!.slice(0, eq), value: pos[2]!.slice(eq + 1), ...(project !== '' ? { project } : {}) };
      const raw = await stationClient(engine)(routes.postOpsEnvsSet, { body });
      finish(cli, raw, () => cli.stdout.write(`${(text(raw) as { detail: string }).detail}\n`));
      return;
    }
    case 'credential': {
      only('credential', 'commit', 'wi');
      if (pos[1] !== 'set' || pos.length !== 4) throw new Error('ops envs credential: want set <env> NAME (the value on stdin)');
      if (pos[3]!.includes('=')) throw new Error('ops envs credential set: the value is read from stdin, never from the command line');
      const body = { env: pos[2]!, name: pos[3]!, value: readCredential(cli), ...(project !== '' ? { project } : {}) };
      const raw = await stationClient(engine)(routes.postOpsEnvsCredential, { body });
      finish(cli, raw, () => cli.stdout.write(`${(text(raw) as { detail: string }).detail}\n`));
      return;
    }
    case 'deploy': {
      if (pos.length !== 2) throw new Error('ops envs deploy: name one environment');
      const body = { env: pos[1]!, ...(project !== '' ? { project } : {}), ...(flags.commit !== '' ? { commit: flags.commit } : {}), ...(flags.wi !== '' ? { wi: flags.wi } : {}) };
      const raw = await stationClient(engine)(routes.postOpsEnvsDeploy, { body });
      const v = text(raw) as { record: Last & { env: string; project: string }; log_tail: string; evidence: string };
      finish(cli, raw, () => {
        const r = v.record;
        let b = `env ${r.env} (${r.project}) at ${r.commit.slice(0, 12)}: ${r.result}${r.detail ? ': ' + r.detail : ''}\n`;
        if (v.evidence !== '') b += `evidence ${v.evidence}\n`;
        b += `log: ${r.log}\n`;
        if (v.log_tail !== '') b += `--- output (tail, redacted)\n${v.log_tail}${v.log_tail.endsWith('\n') ? '' : '\n'}`;
        cli.stdout.write(b);
      });
      if (v.record.result !== 'ok') throw new ExitStatus(1);
      return;
    }
    default:
      throw new Error(`ops envs: unknown action ${JSON.stringify(action)} (list, show, set, credential, deploy)`);
  }
}
