//
// `verbs` is the kernel's table entry for this directory (C0 interface.md
// §1.2). The ops answer, override, opsStatus, taskList and taskShow are
// the station's to call directly (F1): the same checks, the same requests.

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

export { answer, answerCheck, ownerMessageLine, ParkError, type AnswerInput, type AnswerResult } from '@polyforge/execution';
export { opsStatus } from './verbs_daemon.ts';
export { override, overrideRequest, renderOverrideView, renderOverrideWrite, type OverrideInput, type OverrideResult } from './verbs_override.ts';
export { taskList, taskShow } from './verbs_task.ts';
export { renderStatus } from './render.ts';
