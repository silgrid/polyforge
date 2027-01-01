import type { Harness, Session } from '@polyforge/contract';

export type TryoutEnsureResponse = {
  sessionId: string;
  harness: Harness;
  cwd: string;
  opening?: string;
  agent?: Session['agent'];
};

export function tryoutEnsureBody(
  tryout: { kind: 'agent' | 'skill'; id: string },
  cwd: string,
  options: { project?: string; harness?: Harness } = {},
) {
  return {
    type: 'ensure_session' as const,
    tryout,
    cwd,
    ...(options.project && { project: options.project }),
    ...(options.harness && { harness: options.harness }),
  };
}

export function tryoutSessionFrom(response: TryoutEnsureResponse): Session & { opening?: string } {
  return {
    id: response.sessionId,
    harness: response.harness,
    cwd: response.cwd,
    title: '',
    archived: false,
    workspace: null,
    general: false,
    ...(response.agent && { agent: response.agent }),
    ...(response.opening && { opening: response.opening }),
  };
}
