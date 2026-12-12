// How the pages name an AIHub and its projects (D1, owner 2026-12-02): the Cell that is the host's built-in AIHub
// reads 「内置 AIHub」; any other Cell by its profile.
import type { Binding, CellRef } from '../../../../packages/contract/src/index.ts';

type NamedCell = Pick<CellRef, 'profile' | 'builtin'>;

const builtinCell = (cells: readonly NamedCell[] | undefined, profile: string) =>
  Boolean(cells?.some(cell => cell.profile === profile && cell.builtin));

/** 「内置 AIHub」 or 「AIHub <profile>」. */
export const aihubName = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? '内置 AIHub' : `AIHub ${profile}`;

/** A project in the pickers' short form `<profile>.<项目>` (owner 2026-12-01); the built-in AIHub's reads 「内置 AIHub·项目」. */
export const projectLabel = (cells: readonly NamedCell[] | undefined, profile: string, project: string) =>
  builtinCell(cells, profile) ? `内置 AIHub·${project}` : `${profile}.${project}`;

/** A Cell in the pickers: 「内置 AIHub」 or its profile. */
export const cellLabel = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? '内置 AIHub' : profile;

/** A workspace's mapped projects, 「<AIHub>·<项目>」 each. */
export const mappedProjects = (cells: readonly NamedCell[] | undefined, bindings: readonly Binding[]) =>
  bindings.flatMap(binding => binding.projects.map(project => `${aihubName(cells, binding.profile)}·${project}`));
