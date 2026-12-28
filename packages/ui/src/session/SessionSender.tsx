import type { PanelProps } from './session-panel-props.ts';
import { useSessionPane } from './useSessionPane.tsx';

/** Mounted only while no view shows the session, or both would send. */
export function SessionSender(props: PanelProps) {
  useSessionPane(props);
  return null;
}
