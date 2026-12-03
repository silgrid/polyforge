import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { contains } from './config.ts';

// The station's start precondition. The Bundle (and the pf inside it) only reaches images whose HOME lies on the
// state volume and that no longer name the harness configuration directories: the harness installs and their
// configuration under HOME must survive a container replacement, and the service reads only the default
// ~/.pi/agent and ~/.claude. An older Mac app or workstation image fails this check; the station still starts,
// reports the issue and refuses what would write outside the state volume.
// Transition code for those older apps and images, with every use of `stationIssue` and src.ts's deletion of their
// variables: delete it all at the v0.3.0 release (v0.3.0 正式版发布时删除).

const configVariables = ['PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR'] as const;

/** Why this Mac app or workstation image is too old for the station, or undefined. `state` is the canonical state directory. */
export function stationPreflight(state: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
  const reasons: string[] = [];
  let canonicalHome = isAbsolute(home) ? resolve(home) : undefined;
  if (canonicalHome) {
    try { canonicalHome = realpathSync(canonicalHome); } catch { /* not created yet: compare the path itself */ }
  }
  if (!canonicalHome || canonicalHome === state || !contains(state, canonicalHome)) {
    reasons.push(`HOME（${home || '未设置'}）不在主机状态目录 ${state} 内`);
  }
  const named = configVariables.filter(name => env[name] !== undefined);
  if (named.length) reasons.push(`镜像仍设置了 ${named.join('、')}`);
  return reasons.length ? `需要更新 Mac 应用/主机镜像：${reasons.join('；')}。` : undefined;
}
