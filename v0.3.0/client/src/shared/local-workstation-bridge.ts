export const LOCAL_ORIGIN = 'http://127.0.0.1:30143';
export const UPDATE_LOCAL_WORKSTATION = 'local-workstation:update';

export function isLocalWorkstationEntry(address: string): boolean {
  // The entry can carry renderer deep links in the query or fragment.
  return address.split(/[?#]/, 1)[0] === `${LOCAL_ORIGIN}/app/`;
}

/** A local workstation update's current step (main → page). */
export type LocalUpdatePhase = {
  step: 'checking' | 'downloading' | 'switching' | 'installing' | 'reloading';
  /** One sentence for the page, e.g. 「正在更新本地工作站 v0.4.0，服务会短暂中断…」. */
  text: string;
};

/** What the page shows when an update ends. A result that needs recovery goes to the launcher, never to the page. */
export type LocalUpdateResult = {
  status: 'switched' | 'rolled-back' | 'unchanged' | 'failed' | 'cancelled';
  /** One sentence for the page; empty for a cancelled update. */
  message: string;
};

export type LocalUpdateEvents = {
  /** Calls `listener` with each step of an update in progress; returns the unsubscribe function. */
  onUpdatePhase(listener: (phase: LocalUpdatePhase) => void): () => void;
  /**
   * Calls `listener` with each update's outcome; returns the unsubscribe function. An outcome that arrived while no
   * listener was subscribed, including the one that reloaded or reopened this page, goes to the next subscriber once.
   */
  onUpdateResult(listener: (result: LocalUpdateResult) => void): () => void;
};

/** window.polyforgeLocalWorkstation: present only on the desktop client's own local workstation page. */
export type LocalWorkstationBridge = LocalUpdateEvents & {
  /** Resolves when the update ends on this page; a page the update reloads or replaces learns the outcome from onUpdateResult. */
  update(): Promise<void>;
};
