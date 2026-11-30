import type { KeyObject } from 'node:crypto';

export function compareVersions(left: string, right: string): number;
export function updateConfig(config: unknown): {
  origin: string;
  manifestUrl: string;
  signatureUrl: string;
  publicKey: KeyObject;
  seedVersion: string;
};
