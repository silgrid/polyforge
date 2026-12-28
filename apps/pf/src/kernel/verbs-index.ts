// From source this is null and the kernel imports src/verbs/<dir>/index.ts by computed path. esbuild cannot bundle a
// computed import, so scripts/build.mjs replaces this module with one lazy import per verb module.

export const verbModules: Readonly<Record<string, () => Promise<unknown>>> | null = null;
