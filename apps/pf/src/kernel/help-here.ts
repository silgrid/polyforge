import { envelopeLine, jsonOf } from '@polyforge/contract/host';
import { callEngine, stepWorkItem, taskProcessID } from '@polyforge/execution';
import { asPfError, errorText, PfError } from '@polyforge/kernel';
import { candidates } from '@polyforge/settings';
import { inspectLanes, type LaneRoots } from '@polyforge/workflow/host';
import { DialError } from '../transport/index.ts';
import type { CliContext } from './context.ts';

export interface ProfileRow {
  profile: string;
  projects: string[];
}

export interface AgentRow {
  id: string;
  name: string;
  note: string;
  callable: boolean;
}

export interface WorkflowRow {
  name: string;
  summary: string;
}

export type Section<T> = { items: T[] } | { error: string };

export interface HelpHereReport {
  projects: Section<ProfileRow>;
  agents: Section<AgentRow>;
  harnesses: Section<string>;
  workflows: Section<WorkflowRow>;
}

type Attempt<T> = { ok: true; items: T[] } | { ok: false; reason: string; down: boolean };

interface StatusBody {
  harnesses?: Record<string, { found?: boolean } | null> | null;
  workflows_dir?: string;
  custom_workflows_dir?: string;
}

interface TemplatesBody {
  agents?: { id?: string; name?: string; note?: string; callable?: boolean }[] | null;
}

function permissionReason(cli: CliContext): string {
  if (stepWorkItem(cli.env) !== '') return 'a workflow step has no permission to read this';
  if (taskProcessID(cli.env) !== '') return 'a task agent has no permission to read this';
  return 'no permission to read this';
}

function isDialFailure(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (e instanceof DialError) return true;
  }
  return false;
}

function failure(error: unknown, cli: CliContext): { reason: string; down: boolean } {
  const pf = asPfError(error);
  if (pf !== null && pf.code.endsWith('-403')) return { reason: permissionReason(cli), down: false };
  return { reason: errorText(error), down: isDialFailure(error) };
}

async function readSection<T>(cli: CliContext, read: () => Promise<T[]>): Promise<Attempt<T>> {
  try {
    return { ok: true, items: await read() };
  } catch (error) {
    return { ok: false, ...failure(error, cli) };
  }
}

async function readProjects(cli: CliContext): Promise<ProfileRow[]> {
  const index = await cli.hostIndex();
  return candidates(index, cli.cwd).map(({ profile, projects }) => ({ profile, projects }));
}

async function readAgents(cli: CliContext): Promise<AgentRow[]> {
  const raw = await callEngine(cli.hostContext().engine, 'GET', '/agent/templates');
  const body = (jsonOf(raw) ?? {}) as TemplatesBody;
  return (body.agents ?? []).map((agent) => ({
    id: agent.id ?? '',
    name: agent.name ?? '',
    note: agent.note ?? '',
    callable: agent.callable === true,
  }));
}

function laneRootsOf(status: StatusBody): LaneRoots | null {
  const factory = status.workflows_dir;
  const custom = status.custom_workflows_dir;
  if (typeof factory !== 'string' || factory === '' || typeof custom !== 'string' || custom === '') return null;
  return { factory, custom };
}

async function readStatus(cli: CliContext): Promise<{ harnesses: Attempt<string>; workflows: Attempt<WorkflowRow> }> {
  let raw: unknown;
  try {
    const body = await callEngine(cli.hostContext().engine, 'GET', '/status', { query: 'harnesses=1' });
    raw = jsonOf(body);
  } catch (error) {
    const failed = { ok: false as const, ...failure(error, cli) };
    return { harnesses: failed, workflows: failed };
  }
  const status = (raw ?? {}) as StatusBody;
  const harnesses: Attempt<string> = {
    ok: true,
    items: Object.entries(status.harnesses ?? {})
      .filter(([, value]) => value?.found === true)
      .map(([name]) => name),
  };
  const roots = laneRootsOf(status);
  if (roots === null) {
    return { harnesses, workflows: { ok: false, reason: 'the daemon reports no workflows dir', down: false } };
  }
  const workflows = await readSection(cli, async () => {
    const lanes = await inspectLanes(roots);
    return lanes.map(({ name, header }) => ({ name, summary: header?.summary ?? '' }));
  });
  return { harnesses, workflows };
}

function sectionOf<T>(attempt: Attempt<T>): Section<T> {
  return attempt.ok ? { items: attempt.items } : { error: attempt.reason };
}

function sectionText<T>(title: string, section: Section<T>, line: (item: T) => string): string {
  let text = `${title}\n`;
  if ('error' in section) return `${text}  ${section.error}\n`;
  if (section.items.length === 0) return `${text}  none\n`;
  for (const item of section.items) text += `  ${line(item)}\n`;
  return text;
}

function renderReport(report: HelpHereReport): string {
  const projects = sectionText('Projects bound in this workspace:', report.projects,
    (row) => `AIHub ${row.profile}: ${row.projects.join(', ') || 'none'}`);
  const agents = sectionText("Agents (this host's settings; which this session may start is rule 7 of the session rules):", report.agents,
    (row) => `${row.name}  ${row.id}${row.callable ? '  [callable]' : ''}${row.note ? `  ${row.note}` : ''}`);
  const harnesses = 'error' in report.harnesses
    ? `Harnesses installed:\n  ${report.harnesses.error}`
    : `Harnesses installed:\n  ${report.harnesses.items.join(', ') || 'none'}`;
  const workflows = sectionText('Workflows:', report.workflows,
    (row) => row.summary ? `${row.name}  ${row.summary}` : row.name);
  return `What this host has now:\n\n${projects}\n${agents}\n${harnesses}\n\n${workflows}`;
}

export async function printHelpHere(cli: CliContext): Promise<number> {
  const projects = await readSection(cli, () => readProjects(cli));
  const agents = await readSection(cli, () => readAgents(cli));
  const { harnesses, workflows } = await readStatus(cli);
  const attempts = [projects, agents, harnesses, workflows];
  if (attempts.every((attempt) => !attempt.ok && attempt.down)) {
    const reason = (attempts[0] as { reason: string }).reason;
    const err = new PfError('DAEMON-410', `the station is not running (${reason}) — start the station (open the Polyforge app and connect to this host) and retry`);
    if (cli.json) cli.stderr.write(envelopeLine(err.toAPIError()));
    else cli.stderr.write(`pf: ${err.message}\n`);
    return 1;
  }
  const report: HelpHereReport = {
    projects: sectionOf(projects),
    agents: sectionOf(agents),
    harnesses: sectionOf(harnesses),
    workflows: sectionOf(workflows),
  };
  if (cli.json) cli.stdout.write(JSON.stringify(report) + '\n');
  else cli.stdout.write(renderReport(report));
  return 0;
}
