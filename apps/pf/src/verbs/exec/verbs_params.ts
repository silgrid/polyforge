// verbs_params.ts — `pf params <id>` (polyforge#286 dev.29 C5; Go:
// internal/polyforge/cli/verbs_params.go, polyforge#79): the composed
// params read face — one row per declared step, every param the lane
// declares on it with its final value and the layer it comes from (the
// per-ticket overlay, the workspace yaml, or the lane default). Read-only;
// the write is `pf override --step <id> --param`.

import { protocol } from '../../../../../packages/contract/index.ts';
import type { Verb } from '../../kernel/command.ts';
import { type Writer } from '../../kernel/flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import { finishOrRaw, padRunes } from '../../render/index.ts';
import { paramsView } from '../../transport/daemon.ts';

export const paramsVerb: Verb = {
  usage: 'pf params <id>',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length !== 1) throw new Error('params: expected exactly one work item id');
    cli.bindRef(args[0]!);
    const raw = await paramsView(await cli.engine(), args[0]!);
    finishOrRaw(cli, raw, protocol.ParamsView, (v) => {
      renderParamsView(cli.stdout, v);
      return true;
    });
  },
};

/** Go renderParamsView: one line per step with its status, every declared param's final value and source under it. */
export function renderParamsView(w: Writer, v: protocol.ParamsView): void {
  let b = `work item:  ${v.work_item ?? ''}\nposture:    ${v.posture ?? ''}\n`;
  for (const s of v.steps ?? []) {
    b += `step ${padRunes(s.id ?? '', 14)} status=${s.status || 'not started'}`;
    for (const p of s.params ?? []) b += `\n              param ${p.name ?? ''}=${diagnosticString(p.value ?? '')} (${p.source ?? ''})`;
    b += '\n';
  }
  w.write(b);
}
