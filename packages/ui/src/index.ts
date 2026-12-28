// The shell and the panels read these through the package's root, so the work page (below) stays a chunk of its own.
export { candidateLabel, endedStatus, relativeTime, statusLabel, stepLabel, WorkStatus } from './workitem/labels.tsx';
export { cellQuery, dispatchClient, type DispatchClient } from './workitem/WorkItemParts.tsx';
