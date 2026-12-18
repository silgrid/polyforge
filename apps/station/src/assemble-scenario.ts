import { toolOps } from '@polyforge/contract';
import type { ToolOptions } from '@polyforge/execution';
import { scenarioTools } from '../../../tools/scenario/lib/tools.ts';
import { scenario, type ScenarioPorts } from './faces/scenario.ts';

/** Use the same mailbox for step resumption and page replies. */
export function assembleScenario(options: ToolOptions, ports: Required<Pick<ScenarioPorts, 'bus' | 'mailbox'>> & Pick<ScenarioPorts, 'workflow' | 'state' | 'chat' | 'drafts'>) {
  const tools = scenarioTools({ ...options, mailbox: ports.mailbox.service });
  const face = scenario({ ...ports, tools, toolOps });
  return { tools, face };
}
