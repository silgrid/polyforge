import type { Verb } from '../../kernel/command.ts';
import type { FlagSet } from '../../kernel/flag.ts';
import { parseCommandArgs, subFlags } from '../../kernel/flag.ts';
import { emit } from '../../render/index.ts';
import { fleetLive, MineValues } from '@polyforge/hub';
import { renderFleetLive } from './render.ts';

export { renderFleetLive, shortAge } from './render.ts';

const fleetVerb: Verb = {
  usage:
    'pf fleet live [--project P] [--mine any|reported|assigned|ran] [--machine M]\n\n' +
    '`pf ops` manages this host; `pf fleet` shows the whole fleet as the routed\n' +
    'Cell\'s AIHub sees it — read only.\n\n' +
    'live reads AIHub\'s live view (GET /api/v1/fleet/live): every job running\n' +
    'on a host that reports a live summary with its heartbeat — its state, step\n' +
    'and round, harness and model, how long the step\'s dispatch has run and a\n' +
    'rate-limit backoff (throttled). A host reports\n' +
    'within about 10 s of a change and at least every 60 s; a summary older\n' +
    'than 120 s is marked stale and one older than 5 minutes is gone. AIHub\n' +
    'lists only the jobs of work items the key may read; an AIHub admin\'s\n' +
    'unscoped key also sees every reporting machine with its slots, pending\n' +
    'submits, tasks and drain. A host whose version reports no summary is not\n' +
    'listed.\n\n' +
    '--project narrows to one project (name or id), --machine to one machine.\n' +
    '--mine keeps the jobs of work items you filed (reported), that are\n' +
    'assigned to you (assigned), that run on a machine you operate (ran), or\n' +
    'any of them (any). --json prints AIHub\'s answer as is.',
  setup() {},
  async run(cli, _fs: FlagSet, args) {
    if (args.length === 0) throw new Error('fleet: expected live');
    if (args[0] !== 'live') throw new Error(`fleet: unknown action ${JSON.stringify(args[0])} (expected live)`);
    const f = subFlags(cli, 'fleet live');
    const project = f.string('project', '', 'only this project\'s jobs (name or id)');
    const mine = f.string('mine', '', `only my work items: ${MineValues.join('|')}`);
    const machine = f.string('machine', '', 'only this machine\'s jobs');
    const rest = parseCommandArgs(f, args.slice(1));
    if (rest.length !== 0) throw new Error(`fleet live: unexpected arguments [${rest.join(' ')}]`);
    const input = { project: project.value, mine: mine.value, machine: machine.value };
    cli.bindProject(input.project);
    const { raw, live } = await fleetLive(await cli.opContext(), input);
    if (cli.json) {
      emit(cli, raw);
      return;
    }
    renderFleetLive(cli.stdout, live, cli.now());
  },
};

export const verbs: Record<string, Verb> = { fleet: fleetVerb };
