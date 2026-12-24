import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineUsageError, parseEngineArgs, type EngineLaunch } from './engine/index.ts';
import { readConfig } from '@polyforge/settings/service';
import { withHomebrewBin, withUserBin, errorText } from '@polyforge/kernel';
import { production } from './production.ts';
import { hostTlsProbe } from './station.ts';

async function main(): Promise<void> {
  let launch: EngineLaunch | undefined;
  let launchIssue: string | undefined;
  const args = process.argv.slice(2);
  const releaseRoot = args.length === 0 && basename(process.argv[1] ?? '') === 'station.mjs' ?
    fileURLToPath(new URL('../', import.meta.url)) : undefined;
  try { launch = parseEngineArgs(args); }
  catch (error) {
    if (error instanceof EngineUsageError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 2;
      return;
    }
    launchIssue = errorText(error);
  }
  if (releaseRoot && launch) launch.workflowsDir = join(releaseRoot, 'workflows');
  let config: ReturnType<typeof readConfig>;
  try {
    // The release's TLS pair (<state>/host/tls) decides the https listeners readConfig describes.
    config = { ...readConfig(process.env, releaseRoot, hostTlsProbe), skill: fileURLToPath(new URL('./skills/polyforge', import.meta.url)) };
  } catch (error) {
    process.stderr.write(`${errorText(error)}\n`);
    process.exitCode = 1;
    return;
  }
  // Children must not inherit station login or overrides of their default account directories.
  delete process.env.PF_STATION_PASSWORD;
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  // The process's own PATH, not a copy: the harness lookups read it. An upgrade keeps the host's station.env as it is.
  if (process.env.PATH) process.env.PATH = withHomebrewBin(process.env.PATH);
  let station: ReturnType<typeof production>;
  try {
    station = production(config, launch, { env: withUserBin({ ...process.env }), home: homedir(),
      cwd: process.cwd(), log: line => process.stderr.write(`${line}\n`) }, launchIssue);
  } catch (error) {
    // A boot failure names its own cause (an unreadable TLS pair, a missing release file), not a generic sentence.
    process.stderr.write(`${errorText(error)}\n`);
    process.exitCode = 1;
    return;
  }
  process.once('SIGINT', () => void station.close());
  process.once('SIGTERM', () => void station.close());
  const listeners = [station.server, ...(station.previewServer ? [station.previewServer] : [])];
  try {
    await Promise.all(listeners.map((listener, offset) => new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(config.port + offset, config.host, resolve);
    })));
  } catch {
    process.stderr.write('Could not listen on the configured workstation address.\n');
    process.exitCode = 1;
    await station.close();
    return;
  }
  process.stdout.write(`Workstation listening on ${config.host}:${config.port}\n`);
  await station.start();
}

void main().catch(() => {
  process.stderr.write('Could not start the workstation service.\n');
  process.exitCode = 1;
});
