/**
 * The session rules (polyforge#286 dev.30 FILELINK2, owner 2026-12-05): what the host tells every session it starts
 * with full file access, appended to the system prompt with `--append-system-prompt` — Pi's native launch
 * (adapters/pi.ts) and Claude Code's (adapters/claude.ts) both take this one text. It is not part of the polyforge
 * skill. The first rule makes a path the page can open (client file-link.ts): a file outside the session's workspace
 * named by its absolute path, which the files panel finds in whichever registered workspace holds it. The second
 * (dev.31 PREVIEW, owner 2026-12-05) makes a dev server's link one the page opens (client preview-link.ts): the server
 * under the base /preview/<port>/, which the station forwards (preview.ts), and the link as that bare path. The third
 * puts a static page in the workspace's www/, which the station serves at /files/ (www.ts). A step of a
 * work item never gets these rules: its prompt is the engine's (pf-engine stepagentassets).
 */
export const SESSION_RULES = [
  'Session rules from the Polyforge host:',
  '1. When you refer to a file outside the current workspace (the directory this session works in), write its absolute path,',
  '   such as /workspace/other-workspace/.repo/project/Cargo.toml: not a path relative to another folder, and not an',
  '   "@workspace" prefix. A file inside the current workspace may keep its path relative to the workspace.',
  '2. When you start a web server in this host for the user to open (a dev server, a prototype), serve it under the base',
  "   path /preview/<port>/ (Vite: --base /preview/<port>/; Next.js: basePath '/preview/<port>') and give the user the",
  "   link as that path, /preview/<port>/, with no host name: the host's page opens it, on a phone too.",
  '3. When you make a static page for the user to view in a browser (a report, a prototype, a chart), put it in the',
  "   workspace's www/ folder, in a folder of its own: <workspace>/www/<folder>/index.html, its CSS, scripts and images",
  "   beside it under relative paths. Give the user the link /files/<workspace folder name>/<folder>/ with no host name",
  "   (for /workspace/acme that is /files/acme/<folder>/): the host serves www/ there, on a phone too. No server is needed.",
].join('\n');

