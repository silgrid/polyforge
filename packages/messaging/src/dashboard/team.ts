import {
  isCandidateHarness,
  type DashboardIssue, type LinkNode, type TeamLetter, type TeamReply, type TeamStart,
} from '@polyforge/contract';
import { PfRefusal, type api } from '@polyforge/contract/host';
import { AihubError, keptReads } from '@polyforge/hub';
import { errorText } from '@polyforge/kernel';

export type TeamLinksReader = (
  profile: string,
  params: { from: string; to: string },
) => Promise<api.DashboardLinks | PfRefusal>;

const keptMs = 10_000;
const nodeKinds: ReadonlySet<string> = new Set<LinkNode['kind']>(['person', 'timer', 'session', 'agent']);

function parseTime(raw?: string): number | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function emptyReply(issue: DashboardIssue | { reason: 'old' }): TeamReply {
  return { people: [], nodes: [], starts: [], letters: [], issue };
}

function issueFromFailure(error: unknown): DashboardIssue | { reason: 'old' } {
  const code = error instanceof PfRefusal || error instanceof AihubError ? error.code : '';
  if (code === 'HTTP-404' || code === 'HTTP-405') return { reason: 'old' };
  const rejected = /^[A-Z]+-401$/.test(code);
  const detail = error instanceof PfRefusal ? error.reason() : errorText(error);
  const errorMessage = rejected
    ? 'AIHub 拒绝了此主机保存的密钥。'
    : `无法读取此 AIHub 的全队协作数据${detail ? `（${detail}）` : ''}。`;
  return {
    reason: rejected ? 'keyRejected' : 'unavailable',
    error: errorMessage,
    ...(code && { code }),
    ...(detail && { detail }),
  };
}

export function projectTeamLinks(raw: api.DashboardLinks): TeamReply {
  const people = (raw.people ?? []).map(person => {
    const since = parseTime(person.since);
    return {
      id: person.id,
      name: person.name,
      ...(since !== undefined && { since }),
      ...(typeof person.busy === 'number' && { busy: person.busy }),
    };
  });
  const nodes: LinkNode[] = (raw.nodes ?? []).flatMap(node => {
    if (!nodeKinds.has(node.kind)) return [];
    const harness = node.harness && isCandidateHarness(node.harness) ? node.harness : undefined;
    return [{ id: node.id, kind: node.kind as LinkNode['kind'], name: node.name, ...(harness && { harness }) }];
  });
  const starts: TeamStart[] = (raw.starts ?? []).flatMap(row => {
    const at = parseTime(row.at);
    if (at === undefined) return [];
    return [{
      at, person: row.person, from: row.from, to: row.to,
      ...(row.project && { project: row.project }), count: row.count,
    }];
  });
  const letters: TeamLetter[] = (raw.letters ?? []).flatMap(row => {
    const at = parseTime(row.at);
    return at === undefined ? [] : [{ at, a: row.a, b: row.b, count: row.count }];
  });
  return { people, nodes, starts, letters };
}

export function createTeamLinks(read: TeamLinksReader, now: () => number = Date.now) {
  const shared = keptReads(now);
  return function readTeamLinks(profile: string, from: number, to: number): Promise<TeamReply> {
    const fromIso = new Date(from).toISOString();
    const toIso = new Date(to).toISOString();
    return shared(['dashboard links', profile, fromIso, toIso], keptMs, async () => {
      try {
        const result = await read(profile, { from: fromIso, to: toIso });
        if (result instanceof PfRefusal) return emptyReply(issueFromFailure(result));
        return projectTeamLinks(result);
      } catch (error) {
        return emptyReply(issueFromFailure(error));
      }
    });
  };
}
