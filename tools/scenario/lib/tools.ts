import { runTools, type ToolInputs, type ToolOptions, type ToolPrincipal } from '@polyforge/execution';
import { toolCommand } from '@polyforge/pf/verbs/run';

type Binding = (principal: ToolPrincipal, body: ToolInputs[keyof ToolInputs], signal: AbortSignal) => Promise<unknown>;
export function scenarioTools(options: ToolOptions) {
  const tools = runTools({ mergeRules: '.polyforge/integrate.conf', ...options });
  const bindings: Record<string, Binding> = {};
  for (const path of tools.paths) bindings[path] = (principal, input, signal) => tools.call(principal, path, input, signal);
  function cli(principal: ToolPrincipal, argv: string[], signal?: AbortSignal, project?: string) {
    return toolCommand(argv, (path, input, signal) => tools.call(principal, path, input, signal), signal, project);
  }
  return { ...tools, bindings, cli };
}
