/** A tailnet name: the host's own label, then `<tailnet>.ts.net`, an optional root dot and an optional port. */
const tailnetName = /^([^.:[\]]+)\.[^:[\]]+\.ts\.net\.?(?::\d+)?$/i;

/**
 * The host as the line over the composer shows it (owner 2026-12-03): a tailnet name (`polyforge-gcp-dev.tailaf005a.ts.net`)
 * by its first label only (`polyforge-gcp-dev`); an IP address or any other name as it is.
 */
export function shortHostName(name: string) {
  return tailnetName.exec(name)?.[1] ?? name;
}

/**
 * The 「工作空间 · 主机」 line over the composer: the project (else 普通对话) and the short host; its title carries the full
 * host name and the working directory. Without a location, the working directory, else the harness.
 */
export function sessionPlace(location: { project?: string; workstation: string } | undefined, cwd: string, harness: string) {
  if (!location) return { text: cwd || harness, title: cwd || harness };
  const project = location.project || '普通对话';
  const full = `${project} · ${location.workstation}`;
  return { text: `${project} · ${shortHostName(location.workstation)}`, title: cwd ? `${full}\n${cwd}` : full };
}
