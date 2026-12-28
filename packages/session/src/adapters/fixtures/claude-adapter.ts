// PF_STATION_CLAUDE names the fixture CLI, or a real one by path or by name on PATH.
import { lookPathSync } from '@polyforge/kernel';
import { createClaudeAdapter } from '../claude.ts';

export const claude = createClaudeAdapter(() => lookPathSync(process.env.PF_STATION_CLAUDE?.trim() || 'claude', process.env.PATH ?? '') ?? undefined, '/nonexistent-test-state');
