import type { AutomationRunStatus } from './automation.ts';

export const HERE_KINDS = ['agent', 'skill', 'workflow', 'automation', 'topic'] as const;
export type HereKind = (typeof HERE_KINDS)[number];
export type HereSource = 'builtin' | 'custom' | 'aihub';
export type HereSection<T> = { items: T[] } | { error: string };

export interface HereProject {
  profile: string;
  projects: string[];
}

export interface HereAgentTimer {
  at: string;
  zone: string;
  days?: number[];
  every?: number;
  paused?: true;
}

export interface HereAgentModel {
  harness: string;
  model?: string;
  effort?: string;
}

export interface HereAgent {
  id: string;
  name: string;
  note: string;
  source: HereSource;
  callable: boolean;
  onDuty: boolean;
  liaison?: true;
  models: HereAgentModel[];
  access?: string;
  timers: HereAgentTimer[];
  topics: string[];
}

export interface HereSkill {
  id: string;
  name: string;
  note: string;
  when: string;
  source: HereSource;
  readonly: boolean;
}

export interface HereWorkflowStep {
  id: string;
  kind: 'session' | 'script' | 'tool';
  tool?: string;
  inputs?: Record<string, string>;
  owes?: string[];
  actions?: string[];
}

export interface HereAction {
  name: string;
  label: string;
  alone?: true;
  scope: 'ticket' | 'run';
}

export interface HereWorkflow {
  name: string;
  summary: string;
  source: HereSource;
  params: Record<string, string>;
  steps: HereWorkflowStep[];
  done: string[];
  ticketOnly: boolean;
  error?: string;
}

export interface HereAutomationRun {
  status: AutomationRunStatus;
  at: number;
  reason?: string;
}

export interface HereAutomation {
  id: string;
  name: string;
  note: string;
  source: HereSource;
  enabled: boolean;
  schedule: string;
  topics: string[];
  lastRun?: HereAutomationRun;
}

export interface HereRef {
  id: string;
  name: string;
}

export type HereEventDataType = 'null' | 'boolean' | 'number' | 'string' | 'array' | 'object';

export interface HereTopicEvent {
  at: number;
  dataType?: HereEventDataType;
  dataKeys?: string[];
}

export interface HereTopic {
  name: string;
  emitters: HereRef[];
  listeners: HereRef[];
  lastEvent?: HereTopicEvent;
}

export interface HostHere {
  projects: HereSection<HereProject>;
  harnesses: HereSection<string>;
  agents: HereSection<HereAgent>;
  skills: HereSection<HereSkill>;
  workflows: HereSection<HereWorkflow>;
  actions?: HereSection<HereAction>;
  automations: HereSection<HereAutomation>;
  topics: HereSection<HereTopic>;
}
