export interface Bridge {
  tailnet: {
    status(): Promise<{ connected: boolean }>;
    connect(): Promise<void>;
    disconnect(): Promise<void>;
  };
  net: {
    fetch(request: { url: string; method: string; headers?: Record<string, string>; body?: string }):
      Promise<{ status: number; headers: Record<string, string>; body: string }>;
  };
  secure: {
    get(name: string): Promise<string | null>;
    set(name: string, value: string): Promise<void>;
    remove(name: string): Promise<void>;
  };
  scan: { qr(): Promise<string | null> };
  notify: { show(title: string, body: string): Promise<void> };
  files: { save(name: string, mime: string, base64: string): Promise<boolean> };
  shell: { open(url: string): Promise<void>; back(): Promise<void> };
  app: { info(): Promise<{ platform: 'android' | 'ios'; version: string }> };
}
