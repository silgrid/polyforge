import { ClaudeLogin } from './ClaudeLogin.tsx';

export function AgyLogin(props: Omit<Parameters<typeof ClaudeLogin>[0], 'kind'>) {
  return <ClaudeLogin {...props} kind="agy" />;
}
