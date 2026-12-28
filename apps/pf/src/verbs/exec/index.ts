import type { Verb } from '../../kernel/command.ts';
import { answerVerb, opsVerb, pauseVerb, resumeHostVerb, submitVerb, wrapVerb } from './verbs_daemon.ts';
import { overrideVerb } from './verbs_override.ts';
import { taskVerb } from './verbs_task.ts';

export const verbs: Record<string, Verb> = {
  submit: submitVerb,
  answer: answerVerb,
  pause: pauseVerb,
  resume: resumeHostVerb,
  wrap: wrapVerb,
  override: overrideVerb,
  ops: opsVerb,
  task: taskVerb,
};

export { answer, answerCheck, ownerMessageLine, opsStatus, override, overrideRequest, taskList, taskShow, ParkError,
  type AnswerInput, type AnswerResult, type OverrideInput, type OverrideResult } from '@polyforge/execution';
export { renderOverrideView, renderOverrideWrite } from './verbs_override.ts';
export { renderStatus } from './render.ts';
