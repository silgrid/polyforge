/** A tailnet name: the host's own label, then `<tailnet>.ts.net`, an optional root dot and an optional port. */
const tailnetName = /^([^.:[\]]+)\.[^:[\]]+\.ts\.net\.?(?::\d+)?$/i;

/** A tailnet name by its first label only; an IP address or any other name as it is. */
export function shortHostName(name: string) {
  return tailnetName.exec(name)?.[1] ?? name;
}

/** Without a location, the working directory, else the harness. */
export function sessionPlace(location: { project?: string; workstation: string } | undefined, cwd: string, harness: string) {
  if (!location) return { text: cwd || harness, title: cwd || harness };
  const project = location.project || '对话';
  const full = `${project} · ${location.workstation}`;
  return { text: `${project} · ${shortHostName(location.workstation)}`, title: cwd ? `${full}\n${cwd}` : full };
}
