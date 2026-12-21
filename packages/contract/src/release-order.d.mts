export type ReleaseVersionKind = 'stable' | 'rc' | 'bridge' | 'development' | 'dev' | 'legacy-dev' | 'gmi';

export interface ParsedReleaseVersion {
  version: string;
  kind: ReleaseVersionKind;
  anchor: string;
  development: string | null;
}

export function parseReleasePayloadVersion(value: unknown): ParsedReleaseVersion | undefined;
export function parseReleaseTag(value: unknown): ParsedReleaseVersion | undefined;
export function compareReleaseVersions(left: string, right: string): -1 | 0 | 1;
