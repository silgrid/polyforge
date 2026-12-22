import type { ForgeInput, ToolForge } from './git.ts';
import type { Repo } from './index.ts';

type Pull = { number: number; url: string; headRefOid: string; state: string; mergeCommit?: { oid: string } };
export function pullRequests(port: {
  run(repo: Repo, command: 'git' | 'gh', args: string[]): Promise<string>;
  record: ToolForge['record'];
}): ToolForge {
  async function remote({ repo }: ForgeInput) {
    const out = await port.run(repo, 'git', ['ls-remote', 'origin', `refs/heads/${repo.branch}`]);
    return out.trim().split(/\s+/)[0];
  }
  async function pull({ repo }: ForgeInput): Promise<Pull | undefined> {
    const raw = await port.run(repo, 'gh', ['pr', 'list', '--head', repo.branch, '--base', repo.target, '--state', 'all', '--limit', '1', '--json', 'number,url,state,headRefOid,mergeCommit']);
    return JSON.parse(raw)[0];
  }
  return {
    async inspect(input) {
      const pr = await pull(input);
      return { published: await remote(input), closed: pr?.state === 'CLOSED', head: pr?.headRefOid, merged: pr?.mergeCommit?.oid };
    },
    async publish(input) {
      const { repo, wi, head, title } = input;
      const pr = await pull(input);
      if (pr && pr.state !== 'OPEN') throw new Error('Pull request is not open');
      if (await remote(input) !== head) await port.run(repo, 'git', ['push', 'origin', `${head}:refs/heads/${repo.branch}`]);
      if (pr) return pr.url;
      return (await port.run(repo, 'gh', ['pr', 'create', '--base', repo.target, '--head', repo.branch, '--title', title, '--body', wi])).trim();
    },
    async merge(input) {
      const { repo, head, base } = input;
      const pr = await pull(input);
      if (pr?.mergeCommit) return pr.mergeCommit.oid;
      if (!pr || pr.state !== 'OPEN' || pr.headRefOid !== head) throw new Error('Expected open pull request at verified head');
      const target = await port.run(repo, 'git', ['ls-remote', 'origin', `refs/heads/${repo.target}`]);
      if (target.trim().split(/\s+/)[0] !== base) return null;
      await port.run(repo, 'gh', ['pr', 'merge', String(pr.number), '--merge', '--match-head-commit', head]);
      const commit = (await pull(input))?.mergeCommit?.oid;
      if (!commit) throw new Error('Merge not visible yet');
      return commit;
    },
    record: port.record,
    async clean(input) {
      if (await remote(input) === input.head) await port.run(input.repo, 'git', ['push', 'origin', '--delete', input.repo.branch]);
    },
  };
}
