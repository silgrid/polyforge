import { fileURLToPath } from 'node:url';
import { readConfig } from './config.ts';
import { createHarnesses } from './harnesses.ts';
import { createStation } from './station.ts';
import { stationPreflight } from './station-preflight.ts';

async function main(): Promise<void> {
  let config: ReturnType<typeof readConfig>;
  try {
    // In a Bundle the station runs from <release>/station, whose skills/polyforge is pf's routing skill (session-skills.ts);
    // run from source there is none and nothing is linked.
    config = { ...readConfig(), skill: fileURLToPath(new URL('./skills/polyforge', import.meta.url)),
      workflowAuthorExtension: fileURLToPath(new URL('./pi-extensions/workflow-author/index.ts', import.meta.url)) };
  }
  catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Invalid workstation configuration.'}\n`);
    process.exitCode = 1;
    return;
  }
  // The precondition reads the environment the image started the station with, before the deletions below. Both are
  // transition code for older apps and images: delete at the v0.3.0 release (station-preflight.ts).
  const stationIssue = stationPreflight(config.state);
  if (stationIssue) config.stationIssue = stationIssue;
  // Runtime children must never inherit the station login secret. Pi and Claude keep their configuration in the
  // default ~/.pi/agent and ~/.claude: no child may be pointed elsewhere by an outdated image's variables.
  delete process.env.PF_STATION_PASSWORD;
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  const [{ createPiAdapter }, { createClaudeAdapter }] = await Promise.all([import('./adapters/pi.ts'), import('./adapters/claude.ts')]);
  const harnesses = createHarnesses(config);
  const adapters = {
    pi: createPiAdapter(() => harnesses.executable('pi')),
    claude: createClaudeAdapter(() => harnesses.executable('claude')),
  };
  let station: ReturnType<typeof createStation>;
  try { station = createStation(config, adapters, harnesses); }
  catch { throw new Error('Could not open workstation session state.'); }
  const { server, close } = station;
  server.once('error', () => {
    process.stderr.write('Could not listen on the configured workstation address.\n');
    process.exitCode = 1;
    void close();
  });
  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
  server.listen(config.port, config.host, () => process.stdout.write(`Workstation listening on ${config.host}:${config.port}\n`));
}

void main().catch(() => {
  process.stderr.write('Could not start the workstation service.\n');
  process.exitCode = 1;
});
