// The station side of gate G3 (polyforge#286 dev.29 D1c): a stand-in station process the test kills with SIGKILL.
// It derives one pi step through the production PiSpawner (fakepi behind --pi-bin), its journal line written before
// the spawn answers, then prints `ready <pid>` and waits to be killed. It never prints the token.
//
//   node --conditions=source g3-host.ts <capsuleDir> <wi> <piBin> <dataDir> <operatorAgentDir>
import { PiSpawner } from '../../src/runtime/spawn/index.ts';
import { TokenRegistry } from '../../src/token/index.ts';
import { journalTo } from './gates.ts';

const [capsuleDir, wi, piBin, dataDir, operatorAgentDir] = process.argv.slice(2) as [string, string, string, string, string];
const tokens = new TokenRegistry();
const sp = new PiSpawner({ piBin, machineID: 'm-g3', dataDir, harnessRoot: dataDir, operatorAgentDir }, { tokens, cell: 'default' });
const h = await sp.spawn(new AbortController().signal, {
  workItemID: wi, capsuleDir, sessionHandle: 'fp', spawnN: 1, stepID: 'build', round: 1, initialPrompt: 'begin the step',
  journal: journalTo({ dir: capsuleDir, wi, plans: '' }, 'build', 1, 'pi'),
});
process.stdout.write(`ready ${h.pid()}\n`);
setInterval(() => {}, 60_000);
