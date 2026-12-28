// Null from source: esbuild cannot bundle a computed import, so scripts/build.mjs replaces this module with one lazy import per verb.

export const verbModules: Readonly<Record<string, () => Promise<unknown>>> | null = null;
