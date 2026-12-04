/** How this platform builds a DMG (mac-dmg.mjs). */
export type DmgTools = { kind: 'hdiutil' } | { kind: 'libdmg'; dmg: string; hfsplus: string; mkfs: string };

export function dmgTools(env: Record<string, string | undefined>, platform: string): DmgTools;
export function fileSha256(path: string): string;
export function treeOf(dir: string, prefix: string): string[];
export function sameTree(got: string[], want: string[], what: string): void;
export function buildDmg(options: { app: string; out: string; volume: string; tools: DmgTools; work: string }): void;
export function dmgContents(options: { dmg: string; tools: DmgTools; work: string }): string[];
