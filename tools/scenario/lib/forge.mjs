import { execFileSync } from 'node:child_process';

export function localForge({ repo: source, env }) {
  const git = (...args) => execFileSync('git', args, { cwd: source, env, encoding: 'utf8' }).trim();
  const published = repo => git('branch', '--list', '--format=%(objectname)', repo.branch) || undefined;
  return {
    async inspect({ repo, head }) {
      const parents = git('log', '--first-parent', '--merges', '--format=%H %P', 'main').split('\n');
      const merged = parents.find(line => line.split(' ')[2] === head)?.split(' ')[0];
      const branch = published(repo);
      return { published: branch, head: branch, merged };
    },
    async publish({ repo, head }) {
      git('fetch', '-q', '--no-tags', repo.dir, `${head}:refs/heads/${repo.branch}`);
      return repo.branch;
    },
    async merge({ repo, head, base, wi }) {
      if (published(repo) !== head || git('rev-parse', 'main') !== base) return { commit: null };
      git('merge', '-q', '--no-ff', '-m', `Land ${wi}`, head);
      return { commit: git('rev-parse', 'main') };
    },
    async record({ wi }, commit) { git('update-ref', `refs/landed/${wi}`, commit); },
    async clean({ repo }) { git('update-ref', '-d', `refs/heads/${repo.branch}`); },
  };
}
