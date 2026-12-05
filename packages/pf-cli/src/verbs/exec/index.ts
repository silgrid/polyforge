// @polyforge/pf-cli/verbs/exec — the execution-plane verbs (polyforge#286
// dev.29 C5; Go: internal/polyforge/cli/verbs_daemon.go, verbs_override.go,
// verbs_params.go, verbs_task.go, daemon.go): submit, answer, pause,
// resume, wrap, override, params, ops, task.
//
// `verbs` is the kernel's table entry for this directory (C0 interface.md
// §1.2). The ops answer, override, opsStatus, resume (a blocked work item),
// taskList and taskShow are the station's to call directly (F1): the same
// checks, the same requests.

import type { Verb } from '../../kernel/command.ts';
import { answerVerb, opsVerb, pauseVerb, resumeVerb, submitVerb, wrapVerb } from './verbs_daemon.ts';
import { overrideVerb } from './verbs_override.ts';
import { paramsVerb } from './verbs_params.ts';
import { taskVerb } from './verbs_task.ts';

export const verbs: Record<string, Verb> = {
  submit: submitVerb,
  answer: answerVerb,
  pause: pauseVerb,
  resume: resumeVerb,
  wrap: wrapVerb,
  override: overrideVerb,
  params: paramsVerb,
  ops: opsVerb,
  task: taskVerb,
};

export { answer, answerCheck, opsStatus, ownerMessageLine, ParkError, resume, type AnswerInput, type AnswerResult, type ResumeBlockedResult } from './verbs_daemon.ts';
export { override, overrideRequest, renderOverrideView, renderOverrideWrite, type OverrideInput, type OverrideResult } from './verbs_override.ts';
export { renderParamsView } from './verbs_params.ts';
export { taskList, taskShow } from './verbs_task.ts';
export { renderStatus } from './render.ts';
