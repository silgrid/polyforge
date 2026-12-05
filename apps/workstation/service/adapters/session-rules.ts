/**
 * The session rules (polyforge#286 dev.30 FILELINK2, owner 2026-12-05): what the host tells every session it starts
 * with full file access, appended to the system prompt with `--append-system-prompt` — Pi's native launch
 * (adapters/pi.ts) and Claude Code's (adapters/claude.ts) both take this one text. It is not part of the polyforge
 * skill. The first rule makes a path the page can open (client file-link.ts): a file outside the session's workspace
 * named by its absolute path, which the files panel finds in whichever registered workspace holds it.
 */
export const SESSION_RULES = [
  'Session rules from the Polyforge host:',
  '1. When you refer to a file outside the current workspace (the directory this session works in), write its absolute path,',
  '   such as /workspace/other-workspace/.repo/project/Cargo.toml: not a path relative to another folder, and not an',
  '   "@workspace" prefix. A file inside the current workspace may keep its path relative to the workspace.',
].join('\n');

