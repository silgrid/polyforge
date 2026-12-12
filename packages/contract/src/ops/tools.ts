const run = ['user', 'butler'] as const;
const step = ['step'] as const;

export const toolOps = [
  { face: 'socket', method: 'POST', path: '/run/start', allow: run },
  { face: 'socket', method: 'POST', path: '/run/step', allow: run },
  { face: 'socket', method: 'POST', path: '/run/show', allow: run },
  { face: 'socket', method: 'POST', path: '/run/evidence', allow: run },
  { face: 'socket', method: 'POST', path: '/run/check', allow: run },
  { face: 'socket', method: 'POST', path: '/run/decide', allow: run },
  { face: 'socket', method: 'POST', path: '/run/sync', allow: run },
  { face: 'socket', method: 'POST', path: '/run/publish', allow: run },
  { face: 'socket', method: 'POST', path: '/run/merge', allow: run },
  { face: 'socket', method: 'POST', path: '/run/stop', allow: run },
  { face: 'socket', method: 'POST', path: '/run/wrap', allow: run },
  { face: 'socket', method: 'POST', path: '/run/landings', allow: run },
  { face: 'socket', method: 'POST', path: '/run/known-red', allow: run },
  { face: 'socket', method: 'POST', path: '/run/release-object', allow: run },
  { face: 'socket', method: 'POST', path: '/step/plan', allow: step },
  { face: 'socket', method: 'POST', path: '/step/run', allow: step },
  { face: 'socket', method: 'POST', path: '/step/handoff', allow: step },
] as const;
