// As the host keeps them (packages/session/src/history-images.ts).
import type { HistoryImage } from '@polyforge/contract';

export type KeptImage = Extract<HistoryImage, { sha256: string }>;

const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as const;

export function historyImageUrl(sessionId: string, image: Pick<KeptImage, 'sha256' | 'mimeType'>): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/images/${image.sha256}.${extensions[image.mimeType]}`;
}

/** The history keeps no file name. */
export function historyImageName(image: Pick<KeptImage, 'sha256' | 'mimeType'>): string {
  return `图片-${image.sha256.slice(0, 8)}.${extensions[image.mimeType]}`;
}

export function historyImageLabel(omitted: Extract<HistoryImage, { omitted: string }>['omitted']): string {
  return omitted === 'too-large' ? '图片未保存：超过单张 5 MB' : '图片未保存：本会话的图片已满 100 MB';
}
