export type WindowChrome = {
  titleBar: 'inset';
  trafficLights: { width: number };
  fullScreen: boolean;
  onFullScreenChange(listener: (fullScreen: boolean) => void): () => void;
  glassRail(): void;
};

export type AppFileSource = { url: string } | { bytes: Blob };

export type AppFileResult = { ok: true } | { ok: false; code: 'cancelled' | 'refused' | 'failed'; message: string; status?: number };

export type AppHost = {
  id: string;
  name: string;
  origin: string;
  current: boolean;
  status: 'online' | 'offline' | 'refused' | 'checking' | 'unchecked' | 'revoked';
  detail?: string;
};

export type AppHostSwitchResult = { ok: true } | { ok: false; code: 'not-found' | 'revoked' | 'tailscale' | 'unreachable' | 'refused' | 'failed'; message: string };

export type PhoneHostBridge = {
  listHosts(): Promise<AppHost[]>;
  switchHost(id: string): Promise<AppHostSwitchResult>;
  openHostList(): void;
};

export type PhoneAppBridge = PhoneHostBridge & {
  platform: 'android';
  version: string;
  onBack(listener: () => boolean): () => void;
  onBottomInset(listener: (px: number) => void): () => void;
  onKeyboard(listener: (px: number) => void): () => void;
  onConnection(listener: (down: boolean) => void): () => void;
  retryConnection(): void;
  reauth(): Promise<boolean>;
  saveFile?(source: AppFileSource, name: string, mime: string): Promise<AppFileResult>;
  readClipboard(): Promise<{ text: string; truncated: boolean } | null>;
};

export type PageBridge = Partial<PhoneAppBridge> & {
  windowChrome?: WindowChrome;
  setThemeSource(theme: 'system' | 'light' | 'dark', canvas?: string): void;
};

export type MobileAccessPhase = 'off' | 'wait-login' | 'publish' | 'signed-out' | 'not-running' | 'unavailable' |
  'no-certificate' | 'serve-unavailable' | 'serve-not-ready' | 'serving';
export type MobileAccessState = {
  enabled: boolean;
  phase: MobileAccessPhase;
  hostName: string;
  loginUrl?: string;
  dnsName?: string;
};
export type MobileAccessCode = 'busy' | 'login-timeout' | 'login-failed' | 'not-ready' | 'https-unavailable' |
  'serve-status-failed' | 'port-conflict' | 'serve-failed' | 'op-failed';
export type MobileAccessResult = { ok: true } | { ok: false; code: MobileAccessCode; message: string };
export type MobileAccessBridge = {
  state(): Promise<MobileAccessState>;
  setEnabled(enabled: boolean): Promise<MobileAccessResult>;
  login(hostname: string): Promise<MobileAccessResult>;
};
