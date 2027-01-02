const envKeys = ['HOME', 'XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'POLYFORGE_CONFIG_DIR'] as const;

export function isolateHome(home: string): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of envKeys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.HOME = home;
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}
