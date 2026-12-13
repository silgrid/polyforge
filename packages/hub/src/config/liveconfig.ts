import { durationNanos } from '@polyforge/kernel';
import { DefaultLanguage, Plan, type HostConfig, type ProjectSettings, type WorkspaceSection } from '@polyforge/settings';

function substringRules(pats: readonly string[] | null): RegExp[] | null {
  return pats === null ? null : pats.map(p => new RegExp(p.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'iu'));
}

/** A reload replaces snapshots; a claim holding the previous settings must not follow the edit. */
export class LiveState {
  private mapping: Plan;
  private claudeBin: string;
  private stepTimeout: bigint;
  private stallWindow: bigint;
  private projects = new Map<string, Map<string, ProjectSettings>>();
  private agentLanguage = '';
  private models: string[] = [];
  private transientRules: RegExp[] | null = null;
  private modelRules: RegExp[] | null = null;
  private slowMedian = 0n;
  private slowP90 = 0n;

  constructor(m: Plan | null, claudeBin: string, stepTimeout: bigint, stallWindow: bigint) {
    this.mapping = m ?? Plan.empty();
    this.claudeBin = claudeBin;
    this.stepTimeout = stepTimeout;
    this.stallWindow = stallWindow;
  }

  getMapping(): Plan { return this.mapping; }
  setMapping(m: Plan | null): void { this.mapping = m ?? Plan.empty(); }

  getClaudeBin(): string { return this.claudeBin; }
  setClaudeBin(v: string): void { this.claudeBin = v; }
  getStepTimeout(): bigint { return this.stepTimeout; }
  setStepTimeout(v: bigint): void { this.stepTimeout = v; }
  getStallWindow(): bigint { return this.stallWindow; }
  setStallWindow(v: bigint): void { this.stallWindow = v; }

  setProjects(profile: string, workspaces: Record<string, WorkspaceSection>): void {
    this.projects = projectsOf(profile, workspaces);
  }

  project(workspace: string, name: string): ProjectSettings | undefined {
    return structuredClone(this.projects.get(workspace)?.get(name));
  }

  getDefaultModels(): string[] { return [...this.models]; }
  getAgentLanguage(): string { return this.agentLanguage || DefaultLanguage; }

  setHost(host: Required<HostConfig>): void {
    this.models = [...host.default_models];
    this.agentLanguage = host.agent_language;
    this.setTransientErrorPatterns(host.transient_error_patterns);
    this.setModelErrorPatterns(host.model_error_patterns);
    this.slowMedian = durationNanos(host.slow_model_median)!;
    this.slowP90 = durationNanos(host.slow_model_p90)!;
  }

  setTransientErrorPatterns(pats: readonly string[] | null): void {
    this.transientRules = substringRules(pats);
  }
  setModelErrorPatterns(pats: readonly string[] | null): void {
    this.modelRules = substringRules(pats);
  }
  getTransientErrorRules(): RegExp[] | null { return this.transientRules === null ? null : [...this.transientRules]; }
  getModelErrorRules(): RegExp[] | null { return this.modelRules === null ? null : [...this.modelRules]; }
  getSlowModelMedianLatency(): bigint { return this.slowMedian; }
  getSlowModelP90Latency(): bigint { return this.slowP90; }
}

export function projectsOf(profile: string, workspaces: Record<string, WorkspaceSection>) {
  const projects = new Map<string, Map<string, ProjectSettings>>();
  for (const [path, ws] of Object.entries(workspaces)) {
    if (ws.disabled) continue;
    const mapped = Object.entries(ws.project ?? {}).filter(([, p]) => p.hub === profile);
    if (mapped.length) projects.set(path, new Map(mapped));
  }
  return projects;
}
