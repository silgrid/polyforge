// The Electron client exposes this bridge to the workstation page it shows; a browser tab has none.
// The app checks and installs its own updates from its menu, so the page never reads or drives them.
export const releasesUrl = 'https://github.com/silgrid/polyforge/releases';

/**
 * How the Mac app draws its window: an inset title bar keeps the traffic lights over the page's top left, `width` px
 * wide, and lets the page's toolbar move the window. Older apps and browsers have none.
 */
export type WindowChrome = {
  titleBar: 'inset';
  trafficLights: { width: number };
  /** Whether the window was full screen when the page loaded; macOS hides the traffic lights there. */
  fullScreen: boolean;
  /** Calls `listener` each time the window enters or leaves full screen; returns the unsubscribe function. */
  onFullScreenChange(listener: (fullScreen: boolean) => void): () => void;
};

export type ClientAppBridge = {
  /** Present in a Mac app with an inset title bar. */
  windowChrome?: WindowChrome;
  /**
   * Sets the app's theme (Electron nativeTheme.themeSource) and the window background to match the page's theme.
   * Throws a TypeError for any other value. Present in every client app of this version; older apps have none.
   */
  setThemeSource?(theme: 'system' | 'light' | 'dark'): void;
};
