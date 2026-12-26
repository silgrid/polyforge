// The tests' Claude adapter, found as the station finds it (harnesses.ts): PF_STATION_CLAUDE names the fixture CLI, or
// a real one by path or by name on PATH.
import { createHarnesses } from '../../harnesses.ts';
import { createClaudeAdapter } from '../claude.ts';

const harnesses = createHarnesses({ workspace: '/nonexistent-test-workspace' });
export const claude = createClaudeAdapter(() => harnesses.executable('claude'), '/nonexistent-test-state');
