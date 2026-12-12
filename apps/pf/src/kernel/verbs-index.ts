// verbs-index.ts — the verb modules a bin/pf build carries (polyforge#286
// dev.29 C0). From source this is null and the kernel imports
// src/verbs/<dir>/index.ts by computed path; scripts/build.mjs replaces this
// module with one lazy import per src/verbs/<dir>/index.ts present at build
// time (esbuild cannot bundle a computed import, and a glob import fails
// while no verb lane has landed).

/** dir → its module's loader; null = load by computed path (source mode). */
export const verbModules: Readonly<Record<string, () => Promise<unknown>>> | null = null;
