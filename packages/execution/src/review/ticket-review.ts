// The order matters: the machine checks, then the two facts AIHub schedules by, then one last write of the `## 方案审查`
// section with the status it leads to. A check or a write that fails leaves the ticket's body and status as they were, so
// running the same command again starts over.

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ERROR_CODES, TicketReviewChecksFailed, TicketReviewHeading, acceptanceProblems, answerJSON, briefOf, changeScopeOf,
  releasePlanOf, reviewVerdict, trimSpace, wistatus, withTicketReview,
  type ChangeScope, type EngineResponse, type RouteRequest, type TicketReviewReply,
} from '@polyforge/contract/host';
import { defaultWorkflow, type LaneHeader, type ProjectSettings, type ReviewVerdict } from '@polyforge/contract';
import type { AihubClient } from '@polyforge/hub';
import { GoRawJSON, PfError, asPfError, errorText } from '@polyforge/kernel';
import { deadPredecessors } from '@polyforge/workitem';
import { repoCloneDir } from '@polyforge/workspace';
import { requestText } from '../request.ts';

/** The Cell's own AIHub client; the lease and the facts go out signed by this machine. */
type ReviewHub = Pick<AihubClient,
  'getWorkItemRaw' | 'dependenciesRaw' | 'acquireLease' | 'releaseLease' | 'writeAnalysisFacts' | 'patchWorkItem' | 'addComment'>;

export interface ReviewPorts {
  hub: ReviewHub;
  /** the project's lane by name; null when this host has none of that name */
  laneOf(project: string, bundle: string): LaneHeader | null;
  /** this host's settings of the project, mapped here or not */
  settings(project: string): ProjectSettings;
  /** the project's mapped workspace; throws for an unmapped project */
  workspaceFor(project: string): string;
  log(line: string): void;
  now?: (() => Date) | null;
}

interface Ticket {
  id: string;
  slug: string;
  project: string;
  status: string;
  content: string;
  updated_at: string;
  bundle_name: string;
  attrs: Record<string, unknown> | null;
}

const badInput = (detail: string) => new PfError(ERROR_CODES.ErrDaemonBadInput, detail);
const { StatusDraft, StatusNeedsOwner, StatusReady } = wistatus;

function readReview(content: string, skip: string, by: string, now: Date): { verdict: ReviewVerdict; text: string } {
  if ((trimSpace(content) === '') === (trimSpace(skip) === '')) throw badInput('要么给审查结论（content），要么给免审查的原话（skip），只能给一种');
  if (trimSpace(skip) !== '') {
    const words = trimSpace(skip).replace(/\s*\n\s*/g, ' ');
    return { verdict: 'waived', text: `免审查（${now.toISOString().slice(0, 10)}，${trimSpace(by) || 'owner'}）：${words}` };
  }
  const lines = trimSpace(content).split('\n');
  if (trimSpace(lines[0]!) === TicketReviewHeading) lines.shift();
  const text = trimSpace(lines.join('\n'));
  if (text.split('\n').some(l => /^#{1,2} /.test(trimSpace(l)))) throw badInput('审查结论里不能有一级或二级标题，它会截断「方案审查」一节');
  const verdict = reviewVerdict(text);
  if (verdict === null || verdict === 'waived') throw badInput('审查结论里要有一行「结论：通过」「结论：改后通过」或「结论：退回」');
  return { verdict, text };
}

async function readTicket(hub: ReviewHub, ref: string): Promise<Ticket> {
  const v = JSON.parse(String(await hub.getWorkItemRaw(ref))) as Partial<Ticket>;
  return { id: v.id ?? ref, slug: v.slug || (v.id ?? ref), project: v.project ?? '', status: v.status ?? '', content: v.content ?? '',
    updated_at: v.updated_at ?? '', bundle_name: trimSpace(v.bundle_name ?? ''), attrs: v.attrs ?? null };
}

/** The ticket's own lane, else the project's default workflow. */
function laneName(ports: ReviewPorts, t: Ticket): string {
  if (t.bundle_name !== '') return t.bundle_name;
  try {
    return defaultWorkflow(ports.settings(t.project));
  } catch (err) {
    const head = '项目设置读取失败或不合法，无法确定默认工作流：';
    const known = asPfError(err);
    throw new PfError(known?.code ?? ERROR_CODES.ErrDaemonConflict, head + (known?.detail ?? errorText(err)), known?.extra);
  }
}

/** The declared path itself, or anything under it. */
function under(path: string, declared: string): boolean {
  const d = declared.replace(/\/+$/, '');
  return path === d || path.startsWith(d + '/');
}

/** [] = it fits. confPaths answers null when the repository is not here to read: it is not judged. */
export function laneFitProblems(fits: LaneHeader['fits'], paths: ChangeScope['paths'], confPaths: (repo: string, key: string) => string[] | null): string[] {
  if (!fits) return [];
  const key = fits.conf_paths;
  return paths.filter(p => confPaths(p.repo, key)?.some(d => under(p.path, d)) === false)
    .map(p => `${p.repo}:${p.path} 不在仓库 ${p.repo} 用 ${key} 声明的路径里`);
}

/** One value per line; comments and blanks are skipped. */
export function confDeclared(conf: string, key: string): string[] {
  const out: string[] = [];
  for (const line of conf.split('\n')) {
    const t = trimSpace(line);
    if (t === '' || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0 || trimSpace(t.slice(0, eq)) !== key) continue;
    const v = trimSpace(t.slice(eq + 1));
    if (v !== '') out.push(v);
  }
  return out;
}

/** null when the repository's clone is not here to read. */
function confPaths(ports: ReviewPorts, project: string, repo: string, key: string): string[] | null {
  let dir: string;
  try {
    dir = repoCloneDir(ports.workspaceFor(project), repo);
  } catch {
    return null;
  }
  if (!existsSync(dir)) return null;
  const conf = join(dir, '.polyforge', 'verify-scope.conf');
  return existsSync(conf) ? confDeclared(readFileSync(conf, 'utf8'), key) : [];
}

async function checkProblems(ports: ReviewPorts, t: Ticket, lane: string, scope: ChangeScope): Promise<string[]> {
  const out: string[] = [];
  if (briefOf(t.content) === null) out.push('正文开头缺三句说明（**做什么：**、**为什么：**、**做完后：** 各一行）');
  const header = ports.laneOf(t.project, lane);
  if (header === null) out.push(`${t.bundle_name === '' ? '默认' : '绑定的'}工作流 ${lane} 在本机不可用`);
  else out.push(...laneFitProblems(header.fits, scope.paths, (repo, key) => confPaths(ports, t.project, repo, key)).map(p => `工作流 ${lane} 不适用：${p}`));
  out.push(...acceptanceProblems(t.content), ...scope.problems);
  for (const w of await deadPredecessors(ports.hub, t.id)) out.push(`前置票 ${w.slug} 是 ${w.status}，不会再完成：先解除依赖或改方案`);
  return out;
}

/** AIHub takes the two facts only from the machine holding the ticket's analysis lease. */
async function writeFacts(ports: ReviewPorts, wi: string, scope: ChangeScope): Promise<void> {
  const { hub, log } = ports;
  const lease = { request_id: 'rev_' + randomBytes(8).toString('hex'), work_item: wi };
  let token: string | undefined;
  try {
    ({ token } = await hub.acquireLease('analysis', lease));
  } catch (err) {
    const known = asPfError(err);
    if (known?.code !== ERROR_CODES.ErrCoreConflict) throw err;
    throw new PfError(known.code, `这张票正由另一次审查占着，什么都没有写；最多等 300 秒再运行一次：${known.detail}`, known.extra);
  }
  try {
    await hub.writeAnalysisFacts(wi, { components: scope.components, foundational: scope.foundational });
  } finally {
    await hub.releaseLease('analysis', { key: wi, ...lease, ...(token ? { token } : {}) })
      .catch(err => log(`daemon: review of ${wi}: the analysis lease lapses by itself, its release failed: ${errorText(err)}`));
  }
}

export async function ticketReviewRoute(ports: ReviewPorts, req: RouteRequest): Promise<EngineResponse> {
  const body = requestText(req.body, ['work_item_id', 'content', 'skip', 'by']);
  const ref = trimSpace(body.work_item_id ?? '');
  if (ref === '') throw badInput('work_item_id is required');
  const { verdict, text } = readReview(body.content ?? '', body.skip ?? '', body.by ?? '', ports.now?.() ?? new Date());
  const { hub } = ports;
  const t = await readTicket(hub, ref);
  if (t.status !== StatusDraft && t.status !== StatusNeedsOwner && t.status !== StatusReady) {
    throw new PfError(ERROR_CODES.ErrDaemonConflict, `${t.slug} 是 ${t.status}，只有草稿、等你确认和还没被领的就绪票能审查`);
  }
  if (releasePlanOf(t.attrs).plan !== null) throw new PfError(ERROR_CODES.ErrDaemonConflict, `${t.slug} 是版本票，走「确认发布」，不做方案审查`);
  const lane = laneName(ports, t);
  const scope = changeScopeOf(t.content);
  const problems = await checkProblems(ports, t, lane, scope);
  if (problems.length > 0) {
    throw new PfError(ERROR_CODES.ErrDaemonConflict, `${t.slug} 没有通过检查，票没有改动：\n${problems.map(p => `- ${p}`).join('\n')}`,
      new GoRawJSON(JSON.stringify({ reason: TicketReviewChecksFailed, problems })));
  }
  await writeFacts(ports, t.id, scope);
  const status = verdict === 'pass' || verdict === 'waived' ? StatusNeedsOwner : StatusDraft;
  const binds = status === StatusNeedsOwner && t.bundle_name === '';
  try {
    await hub.patchWorkItem(t.id, {
      content: withTicketReview(t.content, text), expected_updated_at: t.updated_at, ...(binds ? { bundle_name: lane } : {}),
      ...(t.status !== status ? { transition: { from: t.status, to: status, note: 'plan review' } } : {}),
    }, { discard: true });
  } catch (err) {
    const known = asPfError(err);
    if (known?.code !== ERROR_CODES.ErrCoreConflict) throw err;
    throw new PfError(known.code, `${t.slug} 在审查期间被改过，正文和状态没有动；重新看一遍再运行：${known.detail}`, known.extra);
  }
  if (status === StatusNeedsOwner) {
    const b = briefOf(t.content)!;
    const comment = `**做什么：** ${b.what}\n**为什么：** ${b.why}\n**做完后：** ${b.after}\n\n等你确认。`;
    await hub.addComment(t.id, { body: comment }, { discard: true })
      .catch(err => ports.log(`daemon: review of ${t.id}: the ticket waits for its owner, but the comment failed: ${errorText(err)}`));
  }
  const reply: TicketReviewReply = { work_item_id: t.id, slug: t.slug, status, verdict, ...(binds ? { bound_bundle: lane } : {}) };
  return answerJSON(200, JSON.stringify(reply));
}
