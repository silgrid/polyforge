import type { LaneClient, LaneDraft, LaneEntry, LaneRead } from '@polyforge/contract';
export type WorkflowModels = { host: readonly string[]; project?: readonly string[]; steps?: Readonly<Record<string, readonly string[]>>; error?: string };
export type RefreshParticipant = { id: string; dirty(): boolean; flush?(): Promise<boolean> };
export type WorkflowCreateDialogProps = {
  client: LaneClient; mode: 'new' | 'clone'; source?: LaneEntry; initialName?: string; initialInput?: string;
  onOpened: (draft: LaneDraft) => void; onClose: () => void;
};
export type WorkflowDraftEditorProps = {
  client: LaneClient; draftId: string; models?: WorkflowModels; onBack: () => void; onSaved: (entry: LaneRead) => void;
  onDiscarded: () => void;
  /** HOME passes registerRefreshParticipant so a host upgrade can flush the draft before reloading. */
  registerRefresh?: (participant: RefreshParticipant) => () => void;
};
