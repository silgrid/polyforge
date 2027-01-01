import type { Harness, LinkNode, TeamLetter, TeamReply, TeamStart } from '@polyforge/contract';
import { PfRefusal, type api } from '@polyforge/contract/host';
import { hubReadIssue, keptReads, type DashboardReadIssue } from '@polyforge/hub';
import { errorText } from '@polyforge/kernel';

export type TeamLinksReader = (
  profile: string,
  params: { from: string; to: string },
  timeoutMs: number,
) => Promise<api.DashboardLinks>;

const keptMs = 10_000;
const readTimeoutMs = 30_000;

function emptyReply(issue: DashboardReadIssue): TeamReply {
  return { people: [], nodes: [], starts: [], letters: [], issue };
}

function issueFromFailure(error: unknown): DashboardReadIssue {
  const code = error instanceof PfRefusal ? error.code : undefined;
  return hubReadIssue(code, () => ({
    unavailable: '无法读取此 AIHub 的全队协作数据。',
    detail: errorText(error),
  }));
}

export function projectTeamLinks(raw: api.DashboardLinks): TeamReply {
  const people = (raw.people ?? []).map(person => ({
    id: person.id,
    name: person.name,
    ...(person.since && { since: Date.parse(person.since) }),
    ...(person.busy != null && { busy: person.busy }),
  }));
  const nodes: LinkNode[] = (raw.nodes ?? []).map(node => ({
    id: node.id,
    kind: node.kind as LinkNode['kind'],
    name: node.name,
    ...(node.harness && { harness: node.harness as Harness }),
  }));
  const starts: TeamStart[] = (raw.starts ?? []).map(row => ({
    at: Date.parse(row.at),
    person: row.person,
    from: row.from,
    to: row.to,
    ...(row.project && { project: row.project }),
    count: row.count,
  }));
  const letters: TeamLetter[] = (raw.letters ?? []).map(row => ({
    at: Date.parse(row.at),
    a: row.a,
    b: row.b,
    count: row.count,
  }));
  return { people, nodes, starts, letters };
}

export function createTeamLinks(read: TeamLinksReader, now: () => number = Date.now) {
  const shared = keptReads(now);
  return function readTeamLinks(profile: string, from: number, to: number): Promise<TeamReply> {
    const fromIso = new Date(from).toISOString();
    const toIso = new Date(to).toISOString();
    return shared(['dashboard links', profile, fromIso, toIso], keptMs, async () => {
      try {
        return projectTeamLinks(await read(profile, { from: fromIso, to: toIso }, readTimeoutMs));
      } catch (error) {
        return emptyReply(issueFromFailure(error));
      }
    });
  };
}
