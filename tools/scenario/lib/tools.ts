import { toolOps, type Service } from '@polyforge/contract';
import { runTools, type ToolInputs, type ToolOptions, type ToolPrincipal } from '@polyforge/execution';
import { toolCommand } from '@polyforge/pf/verbs/run';

type Binding = Service<ToolInputs[keyof ToolInputs], unknown, ToolPrincipal>;
export function scenarioTools(options: ToolOptions) {
  const tools = runTools({ mergeRules: '.polyforge/integrate.conf', ...options });
  const paths = tools.paths.filter(path => toolOps.some(row => row.path === path));
  const bindings: Record<string, (...args: Parameters<Binding>) => Promise<unknown>> = {};
  for (const path of paths) bindings[path] = (principal, input, signal) => tools.call(principal, path, input, signal);
  function cli(principal: ToolPrincipal, argv: string[], signal?: AbortSignal, project?: string) {
    return toolCommand(argv, (path, input, signal) => tools.call(principal, path, input, signal), signal, project);
  }
  return { ...tools, paths, bindings, cli };
}
