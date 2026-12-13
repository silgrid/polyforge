export { CapsuleJSON, DirArtifacts, DirRepos, CapsuleIdentity as Identity } from '@polyforge/contract/host';
export const DirDownloads = 'artifacts/downloads';
export const OversizeManifest = 'artifacts/oversize.json';
export const GitignoreContent = '/repos/\n/artifacts/release-*/\n/' + DirDownloads + '/\n';
export const MaxBlobBytes = 16 << 20;
export const MaxTaskBlobBytes = 100 << 20;
