import type { TasksReply } from '@polyforge/contract';

export function mergeTasks(workflow: TasksReply, timers: TasksReply): TasksReply {
  const before = { ...workflow.before };
  for (const [project, counts] of Object.entries(timers.before)) {
    const other = before[project];
    before[project] = {
      runs: counts.runs + (other?.runs ?? 0),
      done: counts.done + (other?.done ?? 0),
    };
  }
  return {
    ...timers,
    runs: [...workflow.runs, ...timers.runs].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)),
    recent: { ...workflow.recent, ...timers.recent },
    before,
  };
}
