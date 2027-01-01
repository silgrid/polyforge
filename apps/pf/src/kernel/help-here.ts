import {
  HERE_KINDS,
  type HereAction,
  type HereAgent,
  type HereAgentModel,
  type HereAgentTimer,
  type HereAutomation,
  type HereKind,
  type HereRef,
  type HereSection,
  type HereSkill,
  type HereSource,
  type HereTopic,
  type HereWorkflow,
  type HostHere,
} from '@polyforge/contract';
import { envelopeLine, jsonOf } from '@polyforge/contract/host';
import { callEngine } from '@polyforge/execution';
import { asPfError, errorText, exitCode, PfError } from '@polyforge/kernel';
import { DialError } from '../transport/index.ts';
import type { CliContext } from './context.ts';

const OVERVIEW_LIMIT = 10;
const BRIEF_MAX = 80;
const SAFE_SHELL_WORD = /^[A-Za-z0-9._/@:+-]+$/;

const sourceLabels: Readonly<Record<HereSource, string>> = {
  builtin: '内置',
  custom: '自定义',
  aihub: 'AIHub',
};

const isHereKind = (value: string): value is HereKind =>
  (HERE_KINDS as readonly string[]).includes(value);

function shellArg(value: string): string {
  return SAFE_SHELL_WORD.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function isDialFailure(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (e instanceof DialError) return true;
  }
  return false;
}

function writeError(cli: CliContext, code: string, message: string): void {
  if (cli.json) cli.stderr.write(envelopeLine(new PfError(code, message).toAPIError()));
  else cli.stderr.write(`pf: ${message}\n`);
}

function briefText(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > BRIEF_MAX ? `${chars.slice(0, BRIEF_MAX).join('')}…` : flat;
}

function formatRefs(refs: readonly HereRef[]): string {
  if (refs.length === 0) return 'none';
  return refs.map(ref => `${ref.name} (${ref.id})`).join(', ');
}

function formatAgentLine(row: HereAgent): string {
  const tags = [sourceLabels[row.source]];
  if (row.callable) tags.push('可派');
  if (row.onDuty) tags.push('值守');
  const note = briefText(row.note);
  return `${row.name}  ${row.id}  [${tags.join(', ')}]${note ? `  ${note}` : ''}`;
}

function formatSkillLine(row: HereSkill): string {
  const summary = briefText(row.note || row.when);
  return `${row.name || row.id}  ${row.id}  [${sourceLabels[row.source]}]${summary ? `  ${summary}` : ''}`;
}

function formatWorkflowLine(row: HereWorkflow): string {
  if (row.error) {
    return `${row.name}  [${sourceLabels[row.source]}, 损坏]  ${briefText(row.error)}`;
  }
  const summary = briefText(row.summary);
  return `${row.name}  [${sourceLabels[row.source]}]${summary ? `  ${summary}` : ''}`;
}

function formatActionLine(row: HereAction): string {
  const tags = [row.scope === 'ticket' ? '工单' : '通用'];
  if (row.alone) tags.push('整步独占');
  return `${row.name}  [${tags.join(', ')}]  ${briefText(row.label)}`;
}

function formatAutomationLine(row: HereAutomation): string {
  const status = row.enabled ? '启用' : '停用';
  const note = briefText(row.note);
  return `${row.name}  ${row.id}  [${sourceLabels[row.source]}, ${status}]${note ? `  ${note}` : ''}`;
}

function formatTopicLine(item: HereTopic): string {
  const emit = briefText(item.emitters.map(ref => ref.id).join(', ') || '-');
  const listen = briefText(item.listeners.map(ref => ref.name).join(', ') || '-');
  return `${item.name}  [发: ${emit} | 听: ${listen}]`;
}

function sectionText<T>(
  title: string,
  section: HereSection<T>,
  line: (item: T) => string,
  cap?: { kind: HereKind; limit: number },
): string {
  let text = `${title}\n`;
  if ('error' in section) return `${text}  ${briefText(section.error)}\n`;
  if (section.items.length === 0) return `${text}  none\n`;
  const shown = cap && section.items.length > cap.limit ? section.items.slice(0, cap.limit) : section.items;
  for (const item of shown) text += `  ${line(item)}\n`;
  if (cap && section.items.length > cap.limit) {
    text += `  还有 ${section.items.length - cap.limit} 个，用 pf help here ${cap.kind} 看全\n`;
  }
  return text;
}

const agentTitle = "Agents (this host's settings; which this session may start is rule 7 of the session rules):";

function renderOverview(report: HostHere): string {
  const projects = sectionText('Projects:', report.projects,
    row => `AIHub ${row.profile}: ${row.projects.join(', ') || 'none'}`);
  const harnesses = 'error' in report.harnesses
    ? `Harnesses installed:\n  ${briefText(report.harnesses.error)}\n`
    : `Harnesses installed:\n  ${report.harnesses.items.join(', ') || 'none'}\n`;
  const agents = sectionText(agentTitle, report.agents, formatAgentLine, { kind: 'agent', limit: OVERVIEW_LIMIT });
  const skills = sectionText('Skills:', report.skills, formatSkillLine, { kind: 'skill', limit: OVERVIEW_LIMIT });
  const workflows = sectionText('Workflows:', report.workflows, formatWorkflowLine, { kind: 'workflow', limit: OVERVIEW_LIMIT });
  const actions = report.actions ? sectionText('Workflow actions:', report.actions, formatActionLine) : undefined;
  const automations = sectionText('Automations:', report.automations, formatAutomationLine, { kind: 'automation', limit: OVERVIEW_LIMIT });
  const topics = sectionText('Topics:', report.topics, formatTopicLine, { kind: 'topic', limit: OVERVIEW_LIMIT });
  const sections = [projects, harnesses, agents, skills, workflows, actions, automations, topics].filter(Boolean).join('\n');
  return `What this host has now:\n\n${sections}\nDetail: pf help here <agent|skill|workflow|automation|topic> [<name-or-id>]\n`;
}

function formatModel(entry: HereAgentModel): string {
  if (entry.model && entry.effort) return `${entry.harness}:${entry.model} (effort: ${entry.effort})`;
  if (entry.model) return `${entry.harness}:${entry.model}`;
  if (entry.effort) return `${entry.harness} (default model, effort: ${entry.effort})`;
  return `${entry.harness} (default model)`;
}

function formatTimer(timer: HereAgentTimer): string {
  const cadence = timer.every !== undefined
    ? `every ${timer.every}h`
    : timer.days?.length ? `days ${timer.days.join(',')}` : 'daily';
  const paused = timer.paused ? ' [paused]' : '';
  return `${timer.at} (${timer.zone}) ${cadence}${paused}`;
}

function renderAgent(item: HereAgent): string {
  const lines = [
    `Agent: ${item.name} (${item.id})`,
    `  Note: ${item.note || 'none'}`,
    `  Source: ${sourceLabels[item.source]}`,
    `  Models: ${item.models.map(formatModel).join(', ') || 'host default'}`,
    `  Access: ${item.access || 'host default'}`,
    `  Callable: ${item.callable ? 'yes (可派)' : 'no'}`,
    `  On duty: ${item.onDuty ? 'yes (值守)' : 'no'}`,
    `  Timers: ${item.timers.map(formatTimer).join('; ') || 'none'}`,
    `  Listening topics: ${item.topics.join(', ') || 'none'}`,
  ];
  if (!item.liaison) {
    lines.push(`  Start: pf agent start --agent ${shellArg(item.id)} --text "<task>"`);
  }
  return lines.join('\n') + '\n';
}

function renderSkill(item: HereSkill): string {
  return [
    `Skill: ${item.name || item.id} (${item.id})`,
    `  Slug: ${item.id}`,
    `  Source: ${sourceLabels[item.source]}`,
    `  Read-only: ${item.readonly ? 'yes' : 'no'}`,
    `  When: ${item.when || 'none'}`,
  ].join('\n') + '\n';
}

function renderWorkflow(item: HereWorkflow): string {
  if (item.error) {
    return [
      `Workflow: ${item.name}`,
      `  Source: ${sourceLabels[item.source]}`,
      `  Error: ${item.error}`,
    ].join('\n') + '\n';
  }
  const params = Object.entries(item.params).map(([k, v]) => `${k}=${v}`).join(', ') || 'none';
  const steps = item.steps.length === 0
    ? ['  Steps: none']
    : [
      '  Steps:',
      ...item.steps.map(step => {
        const kind = step.kind === 'tool' && step.tool ? `tool:${step.tool}` : step.kind;
        const parts: string[] = [];
        if (step.inputs && Object.keys(step.inputs).length > 0) {
          parts.push(`in: ${Object.entries(step.inputs).map(([k, v]) => `${k}=${v}`).join(', ')}`);
        }
        if (step.owes && step.owes.length > 0) {
          parts.push(`out: ${step.owes.join(', ')}`);
        }
        if (step.actions && step.actions.length > 0) {
          parts.push(`actions: ${step.actions.join(', ')}`);
        }
        const detail = parts.length > 0 ? ` [${parts.join('; ')}]` : '';
        return `    ${step.id} (${kind})${detail}`;
      }),
    ];
  const quoted = shellArg(item.name);
  const noTicket = item.ticketOnly
    ? 'not supported (requires a work item; use pf submit)'
    : `pf workflow start ${quoted} --text "<task>"`;
  return [
    `Workflow: ${item.name}`,
    `  Summary: ${item.summary || 'none'}`,
    `  Source: ${sourceLabels[item.source]}`,
    `  Params: ${params}`,
    ...steps,
    `  Done: ${item.done.join(', ') || 'none'}`,
    `  Start with ticket: pf submit <wi> (for a ready ticket bound to ${quoted})`,
    `  Start without ticket: ${noTicket}`,
  ].join('\n') + '\n';
}

function renderAutomation(item: HereAutomation): string {
  const lastRun = item.lastRun
    ? `${item.lastRun.status} at ${new Date(item.lastRun.at).toISOString()}${item.lastRun.reason ? ` (${item.lastRun.reason})` : ''}`
    : 'none';
  return [
    `Automation: ${item.name} (${item.id})`,
    `  Note: ${item.note || 'none'}`,
    `  Source: ${sourceLabels[item.source]}`,
    `  Status: ${item.enabled ? '启用' : '停用'}`,
    `  Schedule: ${item.schedule}`,
    `  Topics: ${item.topics.join(', ') || 'none'}`,
    `  Last run: ${lastRun}`,
  ].join('\n') + '\n';
}

function renderTopic(item: HereTopic): string {
  let lastEvent = 'none';
  if (item.lastEvent) {
    const at = new Date(item.lastEvent.at).toISOString();
    if (item.lastEvent.dataType === 'object') {
      const keys = item.lastEvent.dataKeys?.join(', ') || '(empty object)';
      lastEvent = `${at}, data keys: ${keys}`;
    } else if (item.lastEvent.dataType) {
      lastEvent = `${at}, data type: ${item.lastEvent.dataType}`;
    } else {
      lastEvent = `${at}, no data`;
    }
  }
  return [
    `Topic: ${item.name}`,
    `  Emitters: ${formatRefs(item.emitters)}`,
    `  Listeners: ${formatRefs(item.listeners)}`,
    `  Last event: ${lastEvent}`,
    `  Emit: pf event send --topic ${shellArg(item.name)} --id "<dedup-id>" --title "<title>" [--data '<json>']`,
  ].join('\n') + '\n';
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const prev = Array.from({ length: n + 1 }, (_, j) => j);
  const curr = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j]!;
  }
  return prev[n]!;
}

function matchScore(query: string, candidate: string): number | undefined {
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (!c) return undefined;
  if (c.includes(q) || q.includes(c)) return 0;
  const dist = editDistance(q, c);
  const limit = Math.max(2, Math.floor(Math.max(q.length, c.length) / 3));
  return dist <= limit ? dist : undefined;
}

function formatSuggestion(id: string | undefined, name: string): string {
  if (!id || id === name) return name;
  return `${name} (${id})`;
}

type LookupOutcome<T> =
  | { ok: true; item: T }
  | { ok: false; code: string; message: string };

function lookupItem<T>(
  kind: HereKind,
  items: readonly T[],
  query: string,
  idOf: (item: T) => string | undefined,
  nameOf: (item: T) => string,
): LookupOutcome<T> {
  const exactId = items.find(item => idOf(item) === query);
  if (exactId) return { ok: true, item: exactId };
  const byName = items.filter(item => nameOf(item) === query);
  if (byName.length === 1) return { ok: true, item: byName[0]! };
  if (byName.length > 1) {
    const lines = byName.map(item => `  ${nameOf(item)}  ${idOf(item)}`);
    return {
      ok: false,
      code: 'DAEMON-409',
      message: `multiple ${kind}s named "${query}"; query by id:\n${lines.join('\n')}`,
    };
  }
  const scored: { label: string; score: number }[] = [];
  for (const item of items) {
    const keys = [idOf(item) ?? '', nameOf(item)].filter(Boolean);
    const scores = keys.map(key => matchScore(query, key)).filter((n): n is number => n !== undefined);
    if (scores.length > 0) {
      scored.push({ label: formatSuggestion(idOf(item), nameOf(item)), score: Math.min(...scores) });
    }
  }
  scored.sort((a, b) => a.score - b.score);
  if (scored.length > 0) {
    const list = scored.slice(0, 5).map(entry => entry.label).join(', ');
    return { ok: false, code: 'DAEMON-404', message: `no ${kind} named "${query}". Similar: ${list}` };
  }
  if (items.length > 0) {
    const list = items.map(item => formatSuggestion(idOf(item), nameOf(item))).join(', ');
    return { ok: false, code: 'DAEMON-404', message: `no ${kind} named "${query}". Available: ${list}` };
  }
  return { ok: false, code: 'DAEMON-404', message: `no ${kind} named "${query}" (none on this host)` };
}

function handleKindList(cli: CliContext, report: HostHere, kind: HereKind): number {
  const show = <T>(title: string, section: HereSection<T>, line: (item: T) => string): number => {
    if ('error' in section) {
      writeError(cli, 'DAEMON-500', section.error);
      return 1;
    }
    cli.stdout.write(cli.json ? JSON.stringify(section.items) + '\n' : sectionText(title, section, line));
    return 0;
  };
  switch (kind) {
    case 'agent': return show(agentTitle, report.agents, formatAgentLine);
    case 'skill': return show('Skills:', report.skills, formatSkillLine);
    case 'workflow': return show('Workflows:', report.workflows, formatWorkflowLine);
    case 'automation': return show('Automations:', report.automations, formatAutomationLine);
    case 'topic': return show('Topics:', report.topics, formatTopicLine);
  }
}

function handleDetail(cli: CliContext, report: HostHere, kind: HereKind, query: string): number {
  const show = <T>(
    section: HereSection<T>,
    idOf: (item: T) => string | undefined,
    nameOf: (item: T) => string,
    render: (item: T) => string,
  ): number => {
    if ('error' in section) {
      writeError(cli, 'DAEMON-500', section.error);
      return 1;
    }
    const found = lookupItem(kind, section.items, query, idOf, nameOf);
    if (!found.ok) {
      writeError(cli, found.code, found.message);
      return 1;
    }
    cli.stdout.write(cli.json ? JSON.stringify(found.item) + '\n' : render(found.item));
    return 0;
  };
  switch (kind) {
    case 'agent': return show(report.agents, item => item.id, item => item.name, renderAgent);
    case 'skill': return show(report.skills, item => item.id, item => item.name, renderSkill);
    case 'workflow': return show(report.workflows, () => undefined, item => item.name, renderWorkflow);
    case 'automation': return show(report.automations, item => item.id, item => item.name, renderAutomation);
    case 'topic': return show(report.topics, () => undefined, item => item.name, renderTopic);
  }
}

async function fetchHostHere(cli: CliContext): Promise<HostHere> {
  const query = new URLSearchParams({ cwd: cli.cwd }).toString();
  const raw = await callEngine(cli.hostContext().engine, 'GET', '/host/here', { query });
  return jsonOf(raw) as HostHere;
}

export async function printHelpHere(cli: CliContext, args: readonly string[] = []): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    cli.stdout.write('usage: pf help here [<agent|skill|workflow|automation|topic> [<name-or-id>]] [--json]\n');
    return 0;
  }
  if (args.length > 0) {
    const kind = args[0]!;
    if (!isHereKind(kind)) {
      writeError(cli, 'DAEMON-400', `unknown kind "${kind}"; expected one of: ${HERE_KINDS.join(', ')}`);
      return 2;
    }
    if (args.length > 2) {
      writeError(cli, 'DAEMON-400', `usage: pf help here ${kind} [<name-or-id>]`);
      return 2;
    }
  }
  let report: HostHere;
  try {
    report = await fetchHostHere(cli);
  } catch (error) {
    if (isDialFailure(error)) {
      const err = new PfError('DAEMON-410', 'the station is not running — start the station (open the Polyforge app and connect to this host) and retry');
      if (cli.json) cli.stderr.write(envelopeLine(err.toAPIError()));
      else cli.stderr.write(`pf: ${err.message}\n`);
      return 1;
    }
    const pf = asPfError(error);
    writeError(cli, pf?.code ?? 'DAEMON-500', pf?.message ?? errorText(error));
    return exitCode(error);
  }
  if (args.length === 1) return handleKindList(cli, report, args[0] as HereKind);
  if (args.length === 2) return handleDetail(cli, report, args[0] as HereKind, args[1]!);
  cli.stdout.write(cli.json ? JSON.stringify(report) + '\n' : renderOverview(report));
  return 0;
}
