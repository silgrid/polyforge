import type { RunRec } from './golden.ts';

// Keep the recorded requests, state and unaffected output; only the host flag and verb intentionally change usage.
export function hostPauseExpectation(run: RunRec): RunRec {
  const [verb, arg, ...rest] = run.argv;
  if (rest.length !== 0) return run;
  if (run.argv.length === 0 || (verb === 'help' && arg === undefined)) {
    const usage = (text: string) => text.replace(
      '  pause          Pause a running WI at the next safe boundary (operator pause: clean_pause on the hub)\n',
      '  pause          Pause a running work item, or pause host admissions with --host\n' +
      '  resume         Reopen host admissions (--host required)\n',
    ).replace(
      '  msg            User-to-user messages: direct and group conversations with permanent, server-owned history\n',
      '  msg            User-to-user messages: direct and group conversations with permanent, server-owned history\n' +
      '  agent          Local agents: this identity, the visible directory and one member\n',
    );
    return { ...run, stdout: usage(run.stdout), stderr: usage(run.stderr) };
  }
  if (verb === 'resume' && run.stderr === 'pf: unknown command "resume" (see `pf help`)\n') {
    return { ...run, exit: 1, stderr: 'pf: resume: expected --host without a work item\n' };
  }
  if (verb === 'pause' && arg === undefined && run.stderr === 'pf: pause: expected exactly one work item id\n') {
    return { ...run, stderr: 'pf: pause: expected exactly one work item id or --host\n' };
  }
  if (verb === 'pause' && arg === '--no-such-flag' && run.stderr === 'flag provided but not defined: -no-such-flag\nUsage of pf pause:\n') {
    return { ...run, stderr: run.stderr + '  -host\n    \tpause admissions across all Cells on this host\n' };
  }
  return run;
}
