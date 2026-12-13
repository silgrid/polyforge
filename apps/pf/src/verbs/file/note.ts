import { api, marshal } from '@polyforge/contract/host';
import { fileNoteList } from '@polyforge/workitem';
import type { CliContext } from '../../kernel/context.ts';
import { diagnosticString } from '@polyforge/kernel';
import { parseCommandArgs, subFlags } from '../../kernel/flag.ts';
import { printJSON } from '../../render/index.ts';

/** The human list: each work item, then its notes (id, kind, state, title). */
function renderList(cli: CliContext, l: api.RunNotesList): void {
  const notes = l.notes ?? [];
  if (notes.length === 0) {
    cli.stdout.write('no notes\n');
    return;
  }
  for (const t of l.tickets ?? []) {
    cli.stdout.write(`${t.slug} [${t.status}] ${t.goal}\n`);
    for (const n of notes) if (n.work_item_id === t.id) cli.stdout.write(`  ${n.id}  ${n.kind}  ${n.state}  ${n.title}\n`);
  }
}

async function runList(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file note list');
  const project = f.string('project', '', 'only this project');
  const milestone = f.string('milestone', '', "only this milestone's work items");
  const state = f.string('state', '', 'only this state: open, handled, follow_up, dropped');
  const rest = parseCommandArgs(f, args);
  if (rest.length > 1) throw new Error('file note list: expected at most one work item id');
  const ref = rest[0] ?? '';
  if (ref !== '' && (project.value || milestone.value || state.value)) {
    throw new Error("file note list: a work item's notes take no filter");
  }
  if (ref !== '') cli.bindRef(ref);
  cli.bindProject(project.value);
  const l = await fileNoteList(await cli.opContext(), { ref, project: project.value, milestone: milestone.value, state: state.value });
  if (cli.json) {
    printJSON(cli.stdout, marshal(api.RunNotesList, l));
    return;
  }
  renderList(cli, l);
}

/** `pf file note list`. */
export async function runNote(cli: CliContext, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === 'list') return runList(cli, rest);
  throw new Error(`file note: expected list, not ${diagnosticString(sub ?? '')} (see \`pf help file\`)`);
}
