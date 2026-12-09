// Stage 1's one-shot commands (interface I4, launcher/README.md). Stage 0 forwards every subcommand it does not own
// here by execve with PF_BOOT_MODE=cli (boot/CONTRACT.md §I1.18.4): `bundle.mjs check` runs `cli.mjs check`.
//   check                                        the channel's version and the base level gate (no supervisor needed)
//   upgrade <version>                            asks the supervisor; after its switch, polls boot-state's lastOutcome
//   revert --expect-current <uuid> --to <uuid>   online revert (§I1.18.3 output and exit codes 0/3/5)
//   aihub status|start|stop|delete | aihub restore <snapshot> | aihub purge <name>...
//   tailscale status|start [hostname]|stop|restart
//   launcher-status
// One JSON line on stdout; a failure's reason code is the last stderr line.
import { check, readChannel, readChoice } from './channel.mjs';
import { bootRelease, bootstrapDir, Failure, paths, reasonOf, ref, uuidPattern, versionParts } from './common.mjs';
import { ask } from './control.mjs';
import { upgradeAnswer, waitOutcome } from './switch.mjs';

const usage = 'usage: bundle.mjs check | upgrade <version> | revert --expect-current <uuid> --to <uuid> | ' +
  'aihub status|start|stop|delete | aihub restore <snapshot> | aihub purge <name>... | tailscale status|start [hostname]|stop|restart | ' +
  'launcher-status';

const print = value => process.stdout.write(`${JSON.stringify(value)}\n`);

async function upgrade(location, self, version) {
  let answer;
  try { answer = await ask(location, { command: 'upgrade', version }); }
  catch (error) {
    // Unreached, the supervisor changed nothing, as with its own refusals; a later failure leaves the outcome open.
    if (error instanceof Failure && error.message === 'supervisor-unavailable') {
      return print({ status: 'unchanged', version: self.version ?? null, reason: 'supervisor-unavailable' });
    }
    print({ status: 'recovery-required', version: self.version ?? null, reason: 'supervisor-unavailable' });
    throw error;
  }
  if (answer.status !== 'switching') return print(answer);
  const outcome = await waitOutcome(location, answer.transition);
  const result = upgradeAnswer(outcome, { version: answer.version }, answer.to);
  print(result);
  if (result.status === 'recovery-required') throw new Failure(result.reason);
}

async function revert(location, self, args) {
  const at = name => args.indexOf(name);
  const expect = args[at('--expect-current') + 1];
  const to = args[at('--to') + 1];
  if (args.length !== 4 || at('--expect-current') < 0 || at('--to') < 0 || !uuidPattern.test(expect ?? '') || !uuidPattern.test(to ?? '')) {
    process.stderr.write('usage\n');
    return 2;
  }
  const answerWith = (status, reason, current, code, detail) => {
    print({ status, mode: 'online', reason, ...(detail && { detail }), current });
    if (reason) process.stderr.write(`${reason}\n`);
    return code;
  };
  let answer;
  try { answer = await ask(location, { command: 'revert', expectCurrent: expect, to }); }
  catch (error) { return answerWith('refused', reasonOf(error, 'supervisor-unavailable'), self.id ? ref(self) : null, 3); }
  if (answer.status === 'refused') return answerWith('refused', answer.reason, answer.current, 3, answer.detail);
  if (answer.status !== 'switching') return answerWith('failed', 'revert-answer-invalid', answer.current ?? null, 5);
  const outcome = await waitOutcome(location, answer.transition);
  if (outcome?.outcome === 'reverted') return answerWith('reverted', null, outcome.to, 0);
  return answerWith('failed', outcome?.reason ?? 'switch-outcome-unknown', outcome?.from ?? answer.current, 5);
}

async function main(argv) {
  // As supervise.mjs (boot/CONTRACT.md 附录 G).
  process.umask(0o022);
  const location = paths();
  const self = bootRelease();
  const [command, ...args] = argv;
  if (command === 'check' && args.length === 0) {
    if (readChoice() !== 'dev') return print(await check(self));
    // Only the supervisor can confirm 开发版 (supervise.mjs updateChannel); without it the image's channel holds.
    try { return print(await ask(location, { command: 'check-update' }, 40_000)); }
    catch (error) {
      if (!(error instanceof Failure) || !['supervisor-unavailable', 'invalid-command'].includes(error.message)) throw error;
    }
    return print(await check(self, { channel: readChannel(bootstrapDir, null) }));
  }
  if (command === 'upgrade' && args.length === 1 && versionParts(args[0])) return upgrade(location, self, args[0]);
  if (command === 'revert') {
    process.exitCode = await revert(location, self, args);
    return;
  }
  if (command === 'launcher-status' && args.length === 0) return print(await ask(location, { command: 'launcher', action: 'status' }));
  // aihub status|start|stop|delete|restore <snapshot>|purge <name>... and tailscale status|start [hostname]|stop|restart:
  // one status object on stdout and exit 0, else the fixed reason code as the last stderr line (aihub-busy prints its
  // {running, pending} line before it) and exit 1.
  if (command === 'aihub' && (['status', 'start', 'stop', 'delete'].includes(args[0]) && args.length === 1 ||
      args[0] === 'restore' && args.length === 2 || args[0] === 'purge' && args.length >= 2 && args.length <= 21) ||
      command === 'tailscale' && (['status', 'start', 'stop', 'restart'].includes(args[0]) && args.length === 1 ||
      args[0] === 'start' && args.length === 2)) {
    const extra = args[1] === undefined ? {} : command === 'tailscale' ? { hostname: args[1] }
      : args[0] === 'purge' ? { names: args.slice(1) } : { snapshot: args[1] };
    let value;
    try { value = await ask(location, { command, action: args[0], ...extra }); }
    catch (error) {
      if (!(error instanceof Failure)) throw new Failure('supervisor-unavailable');
      if (error.extra) process.stderr.write(`${JSON.stringify(error.extra)}\n`);
      throw error;
    }
    return print(value);
  }
  throw new Failure(usage);
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(`${error instanceof Failure ? error.message : 'bundle-operation-unavailable'}\n`);
  process.exitCode = 1;
});
