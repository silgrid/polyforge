// The images a message carries, for the session's composer and the team chat: taking them from a paste, reading them and
// their limits. AttachmentList.tsx shows the pending ones.
import type { ImageAttachment } from '@polyforge/contract';

export type AttachedImage = Pick<ImageAttachment, 'mimeType' | 'data'>;

/** What one message carries: a session's prompt (packages/files/src/images.ts) and a chat message (AIHub) take the same. */
export const imageLimits = {
  count: 4, bytes: 2 * 1024 * 1024, totalBytes: 4 * 1024 * 1024,
  text: '最多发送 4 张图片，单张不超过 2 MB，合计不超过 4 MB。',
} as const;
export const invalidImageText = '图片无效，请选择 PNG、JPEG、GIF 或 WebP。';
const readFailed = '无法读取图片，请重试。';

/** Throw imageLimits.text when adding `added` to `current` would break a limit. */
export function checkImageLimits(current: readonly { size: number }[], added: readonly { size: number }[]): void {
  const total = [...current, ...added].reduce((sum, image) => sum + image.size, 0);
  if (current.length + added.length > imageLimits.count || total > imageLimits.totalBytes
    || added.some(image => image.size > imageLimits.bytes)) throw new Error(imageLimits.text);
}

/** Capture clipboard files synchronously in the paste event. */
export function pastedFiles(clipboard: DataTransfer): File[] {
  const files = Array.from(clipboard.files);
  if (files.length) return files;
  return Array.from(clipboard.items, item => item.kind === 'file' ? item.getAsFile() : null).filter(file => file !== null);
}

/** The image type the bytes themselves say, from their base64. */
export function imageMime(data: string): ImageAttachment['mimeType'] | undefined {
  // Twelve decoded bytes cover all the signatures checked by the workstation.
  const header = atob(data.slice(0, 16));
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return 'image/webp';
}

export function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const fail = () => reject(new Error(readFailed));
    reader.onerror = reader.onabort = fail;
    reader.onload = () => {
      const url = reader.result;
      if (typeof url !== 'string') return fail();
      const comma = url.indexOf(',');
      if (comma < 0 || !url.slice(0, comma).endsWith(';base64')) return fail();
      resolve(url.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}
