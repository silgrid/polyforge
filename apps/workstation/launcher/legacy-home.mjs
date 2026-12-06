// Transition code, moved here from kiri/boot-station.sh (M-design §2.2): move the harness configuration from the
// former custom directories (PI_CODING_AGENT_DIR, CLAUDE_CONFIG_DIR) to their default locations once, only while the
// default location does not exist yet. Claude Code keeps its main state file in CLAUDE_CONFIG_DIR when that is set
// and at ~/.claude.json otherwise, so the file leaves the directory: taken from the old directory before that moves,
// or from ~/.claude where an earlier boot moved the directory without it. Each step is one rename on the state
// volume, so a start interrupted between steps finishes on the next one. A source that is a symbolic link, or is read
// through one, stays in place and is logged: moved, it would keep pointing into another tree.
// Delete after the first formal v0.3.0 tag is released.
import { lstat, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

async function lstatOrNull(path) {
  try { return await lstat(path); } catch { return null; }
}

// adopt('dir'|'file', from, to, ...through): move the directory or regular file FROM to TO; THROUGH are the
// directories FROM is read through when that is not the state volume itself.
async function adopt(type, from, to, ...through) {
  if (!await lstatOrNull(from) || await lstatOrNull(to)) return;
  for (const link of [from, ...through]) {
    if ((await lstatOrNull(link))?.isSymbolicLink()) {
      process.stderr.write(`launcher: left ${from} in place: ${link} is a symbolic link\n`);
      return;
    }
  }
  let info;
  try { info = await stat(from); } catch { return; }
  if (type === 'dir' ? !info.isDirectory() : !info.isFile()) return;
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await rename(from, to);
}

/**
 * Runs the four moves of the former boot-station.sh, in its order. A HOME that is <state>/home under another path (the
 * host's HOME=/root with <state>/home bound there, polyforge#321) is moved into through <state>/home: a rename from the
 * state directory into the bind would cross mount points (EXDEV).
 */
export async function adoptLegacyHome(state = process.env.PF_STATION_STATE ?? '/var/lib/polyforge/station', home = process.env.HOME) {
  if (!home) return;
  try {
    const [here, there] = [await stat(home), await stat(join(state, 'home'))];
    if (here.dev === there.dev && here.ino === there.ino) home = join(state, 'home');
  } catch { /* No such directory: HOME as it is. */ }
  await adopt('dir', join(state, 'pi'), join(home, '.pi/agent'));
  await adopt('file', join(home, '.claude/.claude.json'), join(home, '.claude.json'), join(home, '.claude'));
  await adopt('file', join(state, 'claude/.claude.json'), join(home, '.claude.json'), join(state, 'claude'));
  await adopt('dir', join(state, 'claude'), join(home, '.claude'));
}
