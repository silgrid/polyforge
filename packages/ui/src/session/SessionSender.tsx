import type { PanelProps } from './session-panel-props.ts';
import { useSessionPane } from './useSessionPane.tsx';

/**
 * Sends a session's queued messages while its tab is behind another: the pane's own logic without its elements, so
 * nothing here takes the focus, scrolls or moves the reading position. Mounted only while no view shows the session,
 * as two would each read its status.
 */
export function SessionSender(props: PanelProps) {
  useSessionPane(props);
  return null;
}
