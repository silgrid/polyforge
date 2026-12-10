// One install of a downloaded release (release.mjs stage) in a process of its own, which prefetch.mjs starts at the
// lowest CPU and disk priority so that verifying and unpacking leave the running host alone. stdin: one JSON line
// {location, root, info, origins, exclude}; stdout: the installed release {version, id}; a failure's reason code is
// the last stderr line and the exit code 1.
import { Failure } from './common.mjs';
import { stage } from './release.mjs';

// SIGTERM (the supervisor stops the download) ends the install through its own cleanup: no half tree stays behind.
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
let text = '';
for await (const chunk of process.stdin) text += chunk;
try {
  const { location, root, info, origins, exclude } = JSON.parse(text);
  const installed = await stage(location, { root }, info, origins, { exclude: new Set(exclude), signal: stop.signal });
  if (stop.signal.aborted) throw new Failure('update-replaced');
  process.stdout.write(`${JSON.stringify(installed)}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Failure ? error.message : 'archive-layout-invalid'}\n`);
  process.exitCode = 1;
}
