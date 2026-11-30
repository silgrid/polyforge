// The Electron client exposes this bridge to the workstation page it shows.
// A browser tab has no bridge, so the page shows only the workstation version.
export const CLIENT_APP_STATE = 'client-app:state';
export const CLIENT_APP_CHECK = 'client-app:check';
export const CLIENT_APP_INSTALL = 'client-app:install';
export const CLIENT_APP_CHANGED = 'client-app:changed';
export const releasesUrl = 'https://github.com/silgrid/polyforge/releases';

export type ClientUpdatePhase = 'idle' | 'checking' | 'ready' | 'confirming' | 'installing';
export type ClientUpdateSnapshot = {
  /** False when this build has no update feed (unsupported platform or no packaged configuration). */
  available: boolean;
  phase: ClientUpdatePhase;
  /** The downloaded release, once the phase reaches ready. */
  latest?: string;
  /** The outcome of the last finished check. */
  result?: 'current' | 'failed';
};
export type ClientAppState = ClientUpdateSnapshot & { version: string };

export type ClientAppBridge = {
  state(): Promise<ClientAppState>;
  check(): Promise<ClientAppState>;
  install(): Promise<ClientAppState>;
  onChange(listener: (state: ClientAppState) => void): () => void;
};
