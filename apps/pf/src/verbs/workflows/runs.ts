import { socket, type WorkflowRun } from '@polyforge/contract';
import { parseCommandArgs, StringList, subFlags, type CliContext } from '../../kernel/index.ts';
import { finishRead, printTable } from '../../render/index.ts';
import { localClient, requireSession } from '../../transport/index.ts';
import { textOf } from '../run/index.ts';

const states: Record<WorkflowRun['state'], string> = { running: '在跑', waiting: '在等答复', stopped: '已暂停', done: '做完了', failed: '没做成' };

function shown(run: WorkflowRun): string {
  const { id, workflow, state, step, dir, why, trouble, question } = run;
  return [`${id}（${workflow}）${states[state]}${state === 'running' && step ? `，现在是 ${step}` : ''}`, `目录：${dir}`,
    state !== 'running' && why && `原因：${why}`, trouble && `启动智能体没起来：${trouble}`,
    question && `它在等答复：\n${question}\n带着答复接着跑：pf workflow continue ${id} --text "…"`].filter(Boolean).join('\n') + '\n';
}

function idOf(cli: CliContext, action: string, args: readonly string[]): string {
  const [id, ...more] = parseCommandArgs(subFlags(cli, `workflow ${action}`), args);
  if (!id || more.length) throw new Error(`workflow ${action}: expected one run, such as run_3`);
  return id;
}

export const runActions: Record<string, (cli: CliContext, args: readonly string[]) => Promise<void>> = {
  async start(cli, args) {
    const f = subFlags(cli, 'workflow start'), given = new StringList();
    const text = f.string('text', '', 'what this run is to do, or @file');
    const project = f.string('project', '', 'use the settings of this project; needed when the workspace has several');
    f.var(given, 'param', 'one parameter of the workflow, NAME=VALUE; repeat for more');
    const [name, ...more] = parseCommandArgs(f, args);
    if (!name || more.length) throw new Error('workflow start: expected one workflow (see `pf workflow list`)');
    const params = Object.fromEntries(given.items.map(pair => {
      const at = pair.indexOf('=');
      if (at < 1) throw new Error(`workflow start: --param ${pair}: expected NAME=VALUE`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    }));
    await requireSession(cli);
    const raw = await localClient(cli)(socket.workflowStart, { body: { name, cwd: cli.cwd, params, ...(project.value && { project: project.value }), ...(text.value && { text: textOf(text.value) }) } });
    finishRead(cli, raw, JSON.parse, ({ id, workflow, dir }: WorkflowRun) => cli.stdout.write(`${id}（${workflow}）开跑了。\n目录：${dir}\n做完了它会来信叫醒这个会话：不用等，也不用查。看进度：pf workflow status ${id}  暂停：pf workflow stop ${id}\n`));
  },
  async status(cli, args) {
    const [id, ...more] = parseCommandArgs(subFlags(cli, 'workflow status'), args);
    if (more.length) throw new Error('workflow status: expected at most one run');
    const raw = await localClient(cli)(socket.workflowStatus, id ? { query: `id=${encodeURIComponent(id)}` } : undefined);
    if (id) return finishRead(cli, raw, JSON.parse, (run: WorkflowRun) => cli.stdout.write(shown(run)));
    finishRead(cli, raw, JSON.parse, ({ runs }: { runs: WorkflowRun[] }) =>
      printTable(cli.stdout, ['RUN', 'WORKFLOW', 'STATE', 'STEP', 'STARTED'], runs.map(run => [run.id, run.workflow, states[run.state], run.step ?? '-', run.at])));
  },
  async stop(cli, args) {
    const raw = await localClient(cli)(socket.workflowStop, { body: { id: idOf(cli, 'stop', args) } });
    finishRead(cli, raw, JSON.parse, ({ id }: WorkflowRun) => cli.stdout.write(`${id} 已暂停，来信和重启都不会让它自己动。接着跑：pf workflow continue ${id}\n`));
  },
  async continue(cli, args) {
    const f = subFlags(cli, 'workflow continue'), text = f.string('text', '', 'the answer to its question, or a word for the one that runs it; or @file');
    const [id, ...more] = parseCommandArgs(f, args);
    if (!id || more.length) throw new Error('workflow continue: expected one run, such as run_3');
    const raw = await localClient(cli)(socket.workflowContinue, { body: { id, ...(text.value && { text: textOf(text.value) }) } });
    finishRead(cli, raw, JSON.parse, (run: WorkflowRun) => cli.stdout.write(shown(run)));
  },
};
