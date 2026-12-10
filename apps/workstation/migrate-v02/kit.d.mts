export const EXPORT_CONTRACT: string;
export const KIT_SITE_ORIGIN: string;
export const KIT_DIR: string;
export const KIT_FILES: readonly (readonly [member: string, source: string])[];
export function kitPath(sha256: string): string;
export function kitUrl(sha256: string): string;
export function exportKit(dir: string): { bytes: Buffer; sha256: string };
