// The Cell that is the host's built-in AIHub has its own name; any other Cell goes by its profile.

type NamedCell = { profile: string; builtin?: unknown };

export const builtinName = '内置 AIHub';

const builtinCell = (cells: readonly NamedCell[] | undefined, profile: string) =>
  Boolean(cells?.some(cell => cell.profile === profile && cell.builtin));

export const aihubName = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? builtinName : `AIHub ${profile}`;

/** By its own builtin mark. */
export const cellName = (cell: NamedCell) => cell.builtin ? builtinName : `AIHub ${cell.profile}`;

/** The pickers' short form. */
export const projectLabel = (cells: readonly NamedCell[] | undefined, profile: string, project: string) =>
  builtinCell(cells, profile) ? `${builtinName}·${project}` : `${profile}.${project}`;

/** For the pickers. */
export const cellLabel = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? builtinName : profile;
