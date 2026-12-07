export const OCI_INDEX: string;
export const OCI_MANIFEST: string;
export const OCI_CONFIG: string;
export class FixupError extends Error { layout: boolean; constructor(message: string, options?: { layout?: boolean }); }
export type FixupManifest = { digest: string; platform: string | null; name: string | null };
export type FixupResult = { passthrough: boolean; manifests: FixupManifest[] | null };
export function ociFixup(input: AsyncIterable<Buffer>, write: (buffer: Buffer) => Promise<void>): Promise<FixupResult>;
export function containerdName(tag: string): string;
export function main(argv?: string[]): Promise<number>;
