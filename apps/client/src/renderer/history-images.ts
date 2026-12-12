// The history's pictures (owner 2026-12-04): a sent message's and a tool result's images as the host keeps them
// (packages/session/src/history-images.ts), read from the session's image route and zoomed by HistoryImages.tsx.
import type { HistoryImage } from '../../../../packages/contract/src/index.ts';

export type KeptImage = Extract<HistoryImage, { sha256: string }>;

const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as const;

/** The host's address of a kept image: GET /api/sessions/<id>/images/<sha256>.<ext>, the session's own. */
export function historyImageUrl(sessionId: string, image: Pick<KeptImage, 'sha256' | 'mimeType'>): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/images/${image.sha256}.${extensions[image.mimeType]}`;
}

/** The name 「下载」 saves a kept image under: the history keeps no file name, so its type and the start of its sha256. */
export function historyImageName(image: Pick<KeptImage, 'sha256' | 'mimeType'>): string {
  return `图片-${image.sha256.slice(0, 8)}.${extensions[image.mimeType]}`;
}

/** Why the host left an image out, in the history's place for it. */
export function historyImageLabel(omitted: Extract<HistoryImage, { omitted: string }>['omitted']): string {
  return omitted === 'too-large' ? '图片未保存：超过单张 5 MB' : '图片未保存：本会话的图片已满 100 MB';
}
