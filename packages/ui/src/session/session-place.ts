const tailnetName = /^([^.:[\]]+)\.[^:[\]]+\.ts\.net\.?(?::\d+)?$/i;

export function shortHostName(name: string) {
  return tailnetName.exec(name)?.[1] ?? name;
}

export function sessionPlace(location: { project?: string; workstation: string } | undefined, cwd: string, harness: string) {
  if (!location) return { text: cwd || harness, title: cwd || harness };
  const project = location.project || '对话';
  const full = `${project} · ${location.workstation}`;
  return { text: `${project} · ${shortHostName(location.workstation)}`, title: cwd ? `${full}\n${cwd}` : full };
}
