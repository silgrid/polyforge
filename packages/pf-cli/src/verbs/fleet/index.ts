// verbs/fleet — `pf fleet live` (polyforge#286 dev.31 FLEET; ARCH-TELEMETRY §4.3): the fleet as AIHub sees it, read
// only; `pf fleet alerts`: its alert records and settings. `pf ops` manages this host; `pf fleet` shows every host that
// reports to the routed Cell's AIHub. The ops (ops.ts) are what the workstation service calls in process; the verb
// parses, calls them and renders.

import { api, marshal } from '@polyforge/pf-core/contract';
import type { Verb } from '../../kernel/command.ts';
import type { FlagSet } from '../../kernel/flag.ts';
import { parseCommandArgs, subFlags } from '../../kernel/flag.ts';
import { emit } from '../../render/index.ts';
import { alertsConfig, alertsList, fleetLive, MineValues, type AlertsConfigInput } from './ops.ts';
import { renderAlerts, renderAlertSettings, renderFleetLive } from './render.ts';

export {
  alertsConfig, alertsList, fleetLive, fleetLiveCheck, MineValues,
  type AlertsConfigInput, type AlertsListResult, type FleetLiveInput, type FleetLiveResult,
} from './ops.ts';
export { renderAlerts, renderAlertSettings, renderFleetLive, shortAge } from './render.ts';

const fleetVerb: Verb = {
  usage:
    'pf fleet live [--project P] [--mine any|reported|assigned|ran] [--machine M]\n' +
    'pf fleet alerts [--all]\n' +
    'pf fleet alerts config [--group G] [--machine-lost-minutes N] [--rate-limit-minutes N]\n\n' +
    '`pf ops` manages this host; `pf fleet` shows the whole fleet as the routed\n' +
    'Cell\'s AIHub sees it — read only.\n\n' +
    'live reads AIHub\'s live view (GET /api/v1/fleet/live): every job running\n' +
    'on a host that reports a live summary with its heartbeat — its state, step\n' +
    'and round, harness and model, how long the step\'s dispatch has run, a\n' +
    'rate-limit backoff (throttled) and a waiting question. A host reports\n' +
    'within about 10 s of a change and at least every 60 s; a summary older\n' +
    'than 120 s is marked stale and one older than 5 minutes is gone. AIHub\n' +
    'lists only the jobs of work items the key may read; an AIHub admin\'s\n' +
    'unscoped key also sees every reporting machine with its slots, pending\n' +
    'submits, tasks and drain. A host whose version reports no summary is not\n' +
    'listed.\n\n' +
    '--project narrows to one project (name or id), --machine to one machine.\n' +
    '--mine keeps the jobs of work items you filed (reported), that are\n' +
    'assigned to you (assigned), that run on a machine you operate (ran), or\n' +
    'any of them (any). An AIHub that predates the view answers CORE-404 and\n' +
    'the verb fails; one that does not echo --mine is refused rather than shown\n' +
    'unfiltered. --json prints AIHub\'s answer as is.\n\n' +
    'alerts lists the open alert records (--all: the cleared ones of the last\n' +
    '30 days too). An AIHub admin\'s host patrols every minute: a machine whose\n' +
    'last heartbeat held a work item and is older than the machine-lost minutes\n' +
    '(default 10) is lost until its next heartbeat; a model with a job in a\n' +
    'rate-limit backoff at every patrol for the rate-limit minutes (default 5)\n' +
    'is rate-limited until 10 minutes pass without one. A record opens and\n' +
    'clears once however many hosts patrol, and each change posts one team\n' +
    'message to the settings\' group. A machine-lost record shows only to\n' +
    'admins and the machine\'s operator.\n\n' +
    'alerts config shows the settings; with a flag it writes them (an AIHub\n' +
    'admin only): --group names the group conversation by id or by the name\n' +
    'of a group you are in ("" = no team messages); --machine-lost-minutes\n' +
    '3-1440 and --rate-limit-minutes 1-120, 0 turns the kind off. An AIHub\n' +
    'that predates alerts answers 404 and the verb fails naming it.',
  setup() {},
  async run(cli, _fs: FlagSet, args) {
    if (args.length === 0) throw new Error('fleet: expected live or alerts');
    if (args[0] === 'alerts') return runAlerts(cli, args.slice(1));
    if (args[0] !== 'live') throw new Error(`fleet: unknown action ${JSON.stringify(args[0])} (expected live or alerts)`);
    const f = subFlags(cli, 'fleet live');
    const project = f.string('project', '', 'only this project\'s jobs (name or id)');
    const mine = f.string('mine', '', `only my work items: ${MineValues.join('|')}`);
    const machine = f.string('machine', '', 'only this machine\'s jobs');
    const rest = parseCommandArgs(f, args.slice(1));
    if (rest.length !== 0) throw new Error(`fleet live: unexpected arguments [${rest.join(' ')}]`);
    const input = { project: project.value, mine: mine.value, machine: machine.value };
    cli.bindProject(input.project); // --project names its Cell in a shared directory, as pf queue's does
    const { raw, live } = await fleetLive(await cli.opContext(), input);
    if (cli.json) {
      emit(cli, raw);
      return;
    }
    renderFleetLive(cli.stdout, live, cli.now());
  },
};

/** `pf fleet alerts [--all]` and `pf fleet alerts config [flags]`. */
async function runAlerts(cli: Parameters<Verb['run']>[0], args: readonly string[]): Promise<void> {
  if (args[0] === 'config') {
    const f = subFlags(cli, 'fleet alerts config');
    const group = f.string('group', '', 'the group conversation the team messages go to: its id or name ("" = none)');
    const lost = f.int('machine-lost-minutes', 0, 'minutes of silence with work in hand before a machine is lost (3-1440, 0 = off)');
    const rate = f.int('rate-limit-minutes', 0, 'minutes of rate-limit backoff before a model is rate-limited (1-120, 0 = off)');
    const rest = parseCommandArgs(f, args.slice(1));
    if (rest.length !== 0) throw new Error(`fleet alerts config: unexpected arguments [${rest.join(' ')}]`);
    const input: AlertsConfigInput = {};
    if (f.changed('group')) input.group = group.value;
    if (f.changed('machine-lost-minutes')) input.machineLostMinutes = lost.value;
    if (f.changed('rate-limit-minutes')) input.rateLimitMinutes = rate.value;
    const settings = await alertsConfig(await cli.opContext(), input);
    if (cli.json) {
      emit(cli, Buffer.from(marshal(api.AlertSettings, settings), 'utf8'));
      return;
    }
    renderAlertSettings(cli.stdout, settings);
    return;
  }
  const f = subFlags(cli, 'fleet alerts');
  const all = f.bool('all', false, 'the cleared records of the last 30 days too');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 0) throw new Error(`fleet alerts: unexpected arguments [${rest.join(' ')}]`);
  const { raw, list } = await alertsList(await cli.opContext(), { all: all.value });
  if (cli.json) {
    emit(cli, raw);
    return;
  }
  renderAlerts(cli.stdout, list, all.value);
}

/** The kernel's table entry (C0): src/verbs/<dir>/index.ts exports `verbs` keyed by verb name. */
export const verbs: Record<string, Verb> = { fleet: fleetVerb };
