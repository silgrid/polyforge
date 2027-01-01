type NamedCell = { profile: string; builtin?: unknown };

export const builtinName = '内置';
const builtinPhrase = '内置 AIHub';

const builtinCell = (cells: readonly NamedCell[] | undefined, profile: string) =>
  Boolean(cells?.some(cell => cell.profile === profile && cell.builtin));

export const aihubName = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? builtinPhrase : `AIHub ${profile}`;

export const cellName = (cell: NamedCell) => cell.builtin ? builtinPhrase : `AIHub ${cell.profile}`;

export const projectLabel = (cells: readonly NamedCell[] | undefined, profile: string, project: string) =>
  builtinCell(cells, profile) ? `${builtinName}·${project}` : `${profile}.${project}`;

export const cellLabel = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? builtinName : profile;
