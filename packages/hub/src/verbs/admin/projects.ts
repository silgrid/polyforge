// projects.ts — `pf projects` (polyforge#286 dev.29 C3; Go:
// internal/polyforge/cli/verbs_admin.go cmdProjects, projectsDelete,
// projectsMembers, requireProjectMember). M3 project and membership
// management plus the hard delete. The Cell is resolved (GET /profiles)
// right after the action check, as Go builds its client there.
//
// dev.30 addition (owner 12-04, for the T lane; Go has no such flag):
// `projects patch --repos-json <json|@file|->` writes the whole repo list
// with each repo's description; `--repos` keeps Go's spelling and drops
// descriptions, as Go does.

import { api } from '../../../../contract/index.ts';
import { parseCommandArgs, readOneLine, StringList, subFlags, termiosOK, type CliContext, type OpContext, type Reader, type Verb } from '../../../../../apps/pf/src/kernel/index.ts';
import { goQuote, trimSpace } from '@polyforge/pf-core/gostd';
import { finish, finishAs, finishLine, itemList, printJSON } from '../../../../../apps/pf/src/render/index.ts';
import {
  decodeStruct, MemberList, projectsCreate, projectsDeactivate, projectsDelete, projectsGet, projectsList, projectsMembersAdd, projectsMembersList,
  projectsMembersRemove, projectsMembersSetRole, projectsPatch, projectsRestore,
} from './ops.ts';
import { renderProjectMembers, renderProjects } from '../../../../../apps/pf/src/verbs/admin/render.ts';
import { parseRepoRefs, parseReposJSON } from './repos.ts';

/**
 * The terminal seam (Go: the stdinIsTerminal package var): whether stdin is
 * an interactive terminal — not merely a char device (/dev/null is one and
 * is, by spec, the outright refusal). Tests pin it; no pty harness exists.
 */
export const tty = {
  stdinIsTerminal: (r: Reader): boolean => r.fd !== undefined && termiosOK(r.fd),
};

/** Go bufio.Reader.ReadString('\n') on stdin: one line (its newline kept). */
function readLine(r: Reader): string {
  if (r.fd !== undefined) return readOneLine(r.fd);
  const all = r.readAll().toString('utf8');
  const nl = all.indexOf('\n');
  return nl >= 0 ? all.slice(0, nl + 1) : all;
}

export const projectsVerb: Verb = {
  usage: 'pf projects create --name N [--description D]\n' +
    'pf projects list [--show-deactivated]\n' +
    'pf projects get <id-or-name>\n' +
    'pf projects patch <id-or-name> [--repos name=url[,name=url...] | --repos-json <json|@file|->]\n' +
    'pf projects members list <id-or-name>\n' +
    'pf projects members add <id-or-name> --user U --role viewer|writer|maintainer\n' +
    'pf projects members set-role <id-or-name> --user U --role viewer|writer|maintainer\n' +
    'pf projects members remove <id-or-name> --user U [--user U ...]\n' +
    'pf projects delete <id-or-name> [--yes]\n' +
    '\n' +
    "create is open to an admin and to any human user's unscoped key; the\n" +
    "creator becomes the project's maintainer. members list answers any\n" +
    'member (display names included); add, set-role and remove need a\n' +
    'maintainer of the project or an admin, and the last maintainer can be\n' +
    'neither removed nor demoted (CORE-409 LAST_MAINTAINER).\n' +
    '\n' +
    'list is open to every key: an admin sees every project, anyone else the\n' +
    'projects they are a member of (any role); --show-deactivated adds the\n' +
    'deactivated ones, marked. get answers a member or an admin.\n' +
    '\n' +
    "patch replaces the project's task-repo inventory as a whole: --repos takes\n" +
    "name=url pairs (a repo's description is not kept), --repos-json a JSON\n" +
    'array of {"name","url","description"} objects (@file reads a file, -\n' +
    'stdin); --repos "" or --repos-json \'[]\' clears it.\n' +
    '\n' +
    'delete is IRREVERSIBLE and takes no automatic backup: run `pf backup` first\n' +
    "(it does not include the git repos — copy the server's git/ directory too).\n" +
    'Every work item must be terminal and no unrevoked api key may be scoped\n' +
    'to the project. --yes skips the typed-name confirmation; a terminal\n' +
    'prompts for the project name, anything else cancels.\n',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('projects: expected create|list|get|patch|members|delete');
    const ctx = await cli.opContext();
    const [sub, ...rest] = args as [string, ...string[]];
    switch (sub) {
      case 'create': {
        const f = subFlags(cli, 'projects create');
        const name = f.string('name', '', 'project name (required)');
        const desc = f.string('description', '', 'optional project description');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 0 || name.value === '') throw new Error('projects create: --name is required');
        const raw = await projectsCreate(ctx, { name: name.value, description: desc.value });
        finishAs(cli, raw, api.Project, (p) => cli.stdout.write(`created project ${p.name ?? ''} (${p.id ?? ''})\n`));
        return;
      }
      case 'list': {
        const f = subFlags(cli, 'projects list');
        const showDeactivated = f.bool('show-deactivated', false, 'also list deactivated projects (marked)');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 0) throw new Error(`projects list: unexpected arguments [${left.join(' ')}]`);
        const raw = await projectsList(ctx, { showDeactivated: showDeactivated.value });
        finishAs(cli, raw, itemList(api.Project), (l) => renderProjects(cli.stdout, l.items));
        return;
      }
      case 'get': {
        if (rest.length !== 1) throw new Error('projects get: expected exactly one project id or name');
        const raw = await projectsGet(ctx, { project: rest[0]! });
        finish(cli, raw, () => printJSON(cli.stdout, raw ?? ''));
        return;
      }
      case 'patch': {
        const f = subFlags(cli, 'projects patch');
        // --repos is the task-repo inventory as an EXPLICIT FULL
        // REPLACEMENT (the wire face's semantics): omit to leave unchanged,
        // --repos "" clears, every spelling is name=url pairs,
        // comma-separated. --repos-json is the same replacement with
        // descriptions.
        const repos = f.string('repos', '', 'task-repo inventory (explicit full replacement): name=url[,name=url...]');
        const reposJSON = f.string('repos-json', '', 'task-repo inventory with descriptions (explicit full replacement): a JSON array of {"name","url","description"} objects; @file reads a file, - reads stdin');
        const ids = parseCommandArgs(f, rest);
        if (ids.length !== 1) throw new Error('projects patch: expected one project id or name');
        let list: api.ProjectRepo[] | undefined;
        if (f.changed('repos') && f.changed('repos-json')) throw new Error('projects patch: --repos and --repos-json are exclusive');
        if (f.changed('repos')) {
          try {
            list = parseRepoRefs(repos.value);
          } catch (e) {
            throw new Error(`projects patch: ${(e as Error).message}`, { cause: e });
          }
        } else if (f.changed('repos-json')) list = parseReposJSON(reposJSON.value, cli.stdin);
        const raw = await projectsPatch(ctx, { project: ids[0]!, repos: list });
        finishLine(cli, raw, `project ${ids[0]!} updated\n`);
        return;
      }
      case 'members':
        return projectsMembers(cli, ctx, rest);
      case 'deactivate':
      case 'restore': {
        if (rest.length !== 1) throw new Error(`projects ${sub}: expected one project id or name`);
        // the reversible state door needs no confirmation (only the hard delete confirms)
        const raw = sub === 'deactivate' ? await projectsDeactivate(ctx, { project: rest[0]! }) : await projectsRestore(ctx, { project: rest[0]! });
        finishLine(cli, raw, `${sub === 'restore' ? 'restored' : 'deactivated'} project ${rest[0]!}\n`);
        return;
      }
      case 'delete': {
        const f = subFlags(cli, 'projects delete');
        const yes = f.bool('yes', false, 'delete without the typed-name confirmation');
        const ids = parseCommandArgs(f, rest);
        if (ids.length !== 1) throw new Error('projects delete: expected exactly one project id or name');
        return deleteProject(cli, ctx, ids[0]!, yes.value);
      }
      default:
        throw new Error(`projects: unknown action ${goQuote(sub)}`);
    }
  },
};

/**
 * Go projectsDelete: --yes deletes without prompting; a terminal first
 * prints the dry-run preview (the server's dry run IS the terminal check)
 * and requires the project name typed, a wrong name cancelling with no
 * write; without --yes on a non-TTY stdin it refuses with no request at
 * all. The preview and the prompt go to stderr, so stdout carries only the
 * result (the raw body under --json).
 */
async function deleteProject(cli: CliContext, ctx: OpContext, idOrName: string, yes: boolean): Promise<void> {
  if (!yes && !tty.stdinIsTerminal(cli.stdin)) {
    throw new Error('projects delete: stdin is not a terminal and --yes was not given (the delete is irreversible; re-run with --yes, after `pf backup` — the backup does not include the git repos)');
  }
  if (!yes) {
    const res = decodeStruct(api.ProjectDeleteResult, await projectsDelete(ctx, { project: idOrName, dryRun: true }));
    cli.stderr.write(`project ${res.name ?? ''} (${res.id ?? ''}): ${String(res.work_items ?? 0)} work item(s), terminal check: passed\n`);
    cli.stderr.write('the delete is irreversible and takes no automatic backup: run `pf backup` first (it does not include the git repos)\n');
    cli.stderr.write('type the project name to confirm: ');
    let line: string;
    try {
      line = readLine(cli.stdin);
    } catch (e) {
      throw new Error(`projects delete: ${(e as Error).message}`, { cause: e });
    }
    const answer = trimSpace(line);
    if (answer !== (res.name ?? '')) throw new Error(`projects delete: canceled (${goQuote(answer)} does not name the project ${goQuote(res.name ?? '')})`);
  }
  const raw = await projectsDelete(ctx, { project: idOrName, dryRun: false });
  finish(cli, raw, () => {
    let res: api.ProjectDeleteResult;
    try {
      res = decodeStruct(api.ProjectDeleteResult, raw);
    } catch {
      return;
    }
    cli.stdout.write(`deleted project ${res.name ?? ''} (${res.id ?? ''}), ${String(res.work_items ?? 0)} work item(s)\n`);
  });
}

const ROLES = new Set(['viewer', 'writer', 'maintainer']);

/** Go projectsMembers: `members list|add|set-role|remove`: list reads the project, the writes are the project PATCH. */
async function projectsMembers(cli: CliContext, ctx: OpContext, args: string[]): Promise<void> {
  if (args.length === 0) throw new Error('projects members: expected list|add|set-role|remove');
  const [sub, ...rest] = args as [string, ...string[]];
  switch (sub) {
    case 'list': {
      if (rest.length !== 1) throw new Error('projects members list: expected exactly one project id or name');
      const out = await projectsMembersList(ctx, { project: rest[0]! });
      finishAs(cli, out, MemberList, (l) => renderProjectMembers(cli.stdout, l.items));
      return;
    }
    case 'add':
    case 'set-role': {
      const f = subFlags(cli, 'projects members ' + sub);
      const user = f.string('user', '', 'user id (required)');
      const role = f.string('role', 'writer', 'viewer|writer|maintainer');
      const ids = parseCommandArgs(f, rest);
      if (ids.length !== 1 || user.value === '' || (sub === 'set-role' && !f.changed('role'))) throw new Error(`projects members ${sub}: expected <id-or-name> --user U --role R`);
      if (!ROLES.has(role.value)) throw new Error(`projects members ${sub}: --role must be viewer|writer|maintainer`);
      const input = { project: ids[0]!, user: user.value, role: role.value };
      if (sub === 'set-role') {
        finishLine(cli, await projectsMembersSetRole(ctx, input), `member ${user.value} on ${ids[0]!} is now ${role.value}\n`);
      } else {
        finishLine(cli, await projectsMembersAdd(ctx, input), `member ${user.value} upserted on ${ids[0]!} as ${role.value}\n`);
      }
      return;
    }
    case 'remove':
    case 'rm': {
      const f = subFlags(cli, 'projects members remove');
      const users = new StringList();
      f.var(users, 'user', 'user id to remove (repeatable)');
      const ids = parseCommandArgs(f, rest);
      if (ids.length !== 1 || users.items.length === 0) throw new Error('projects members remove: expected <id-or-name> --user U [--user U ...]');
      const raw = await projectsMembersRemove(ctx, { project: ids[0]!, users: users.items });
      finishLine(cli, raw, `removed from ${ids[0]!}: ${users.items.join(',')}\n`);
      return;
    }
    default:
      throw new Error(`projects members: unknown action ${goQuote(sub)}`);
  }
}
