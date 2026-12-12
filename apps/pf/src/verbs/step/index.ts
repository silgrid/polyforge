// The kernel loads this module only for `pf step` and `pf help step`.

import { step } from './verbs_step.ts';

export { stepCall } from './verbs_step.ts';

export const verbs = { step };
