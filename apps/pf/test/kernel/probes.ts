// probes.ts — test-only stand-ins for three Go verbs (cancel, pause, watch
// --once), each a line-for-line copy of the Go verb's path up to and
// including its first request (internal/polyforge/cli verbs_aihub.go:1378
// cmdCancel, verbs_daemon.go:511 cmdPause, verbs_watch.go --once). They
// exist so the cli-unit goldens that reach the kernel only THROUGH a verb
// (error rendering, exit codes, the Cell resolver, the /aihub proxy,
// DAEMON-410) replay before the verb lanes land. Never shipped: the real
// verbs are C2's (cancel), C5's (pause) and C6's (watch).

import { api } from '../../../../packages/contract/index.ts';
import { escapeWorkItemRef } from '@polyforge/hub';
import { commands, VerbMissingError, type Command, type Verb } from '../../src/kernel/index.ts';
import { finishAs, finishLine } from '../../src/render/index.ts';
import { callEngine } from '../../src/transport/index.ts';

const cancel: Verb = {
  usage: 'pf cancel <id>',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length !== 1) throw new Error('cancel: expected exactly one work item id');
    cli.bindRef(args[0]!);
    const raw = await (await cli.aihub()).cancelWorkItem(args[0]!);
    finishAs(cli, raw, api.WorkItem, (wi) => cli.stdout.write(`cancelled ${wi.slug ?? ''} (status ${wi.status ?? ''})\n`));
  },
};

const pause: Verb = {
  usage: 'pf pause <id>',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length !== 1) throw new Error('pause: expected exactly one work item id');
    cli.bindRef(args[0]!);
    const raw = await callEngine(await cli.engine(), 'POST', `/jobs/${escapeWorkItemRef(args[0]!)}/pause`);
    let slug = '';
    try {
      slug = (JSON.parse(raw.toString()) as { slug?: string }).slug ?? '';
    } catch {
      slug = '';
    }
    finishLine(cli, raw, `pause requested for ${slug || args[0]} (clean_pause set on the hub; restart will not auto-resume it)\n`);
  },
};

/** watch: only `watch <wi> --once`'s request (verbs_watch.go: GET /jobs/<wi>/watch?after=0); its renderer is C6's. */
const watch: Verb = {
  usage: 'pf watch <id> --once',
  setup(fs) {
    fs.bool('once', false, 'one snapshot');
  },
  async run(cli, fs, args) {
    if (args.length !== 1 || !fs.changed('once')) throw new VerbMissingError('watch');
    cli.bindRef(args[0]!);
    await callEngine(await cli.engine(), 'GET', `/jobs/${escapeWorkItemRef(args[0]!)}/watch`, { query: 'after=0' });
    // a 2xx snapshot: its renderer is C6's
    throw new VerbMissingError('watch');
  },
};

/** The probe verbs by name (a scratch bin/pf build carries them as src/verbs/{queue,exec,watch}, golden.test.ts). */
export const probeVerbs: Record<string, Verb> = { cancel, pause, watch };
const probes = probeVerbs;

/** The kernel's table with the probe verbs in place of the three rows. */
export const probeTable: readonly Command[] = commands.map((c) => (probes[c.name] ? { ...c, load: async () => probes[c.name]! } : c));
