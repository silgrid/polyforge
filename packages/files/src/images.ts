import type { ImageAttachment } from '../../../apps/workstation/service/adapters/types.ts';
import { HttpError, record } from '../../../apps/workstation/service/http.ts';

const maxImages = 4;
const maxImageBytes = 2 * 1024 * 1024;
const maxTotalBytes = 4 * 1024 * 1024;
export const maxSessionCommandBytes = 6 * 1024 * 1024;

type Mime = ImageAttachment['mimeType'];

export function matchesMime(bytes: Buffer, mimeType: Mime): boolean {
  switch (mimeType) {
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case 'image/jpeg': return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'));
    case 'image/webp': return bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  }
}

export function readImages(input: unknown): ImageAttachment[] {
  if (input === undefined) return [];
  const invalid = () => new HttpError(400, '图片无效，请选择 PNG、JPEG、GIF 或 WebP。', { accepted: false });
  const oversized = () => new HttpError(413, '最多发送 4 张图片，单张不超过 2 MiB，合计不超过 4 MiB。', { accepted: false });
  if (!Array.isArray(input)) throw invalid();
  if (input.length > maxImages) throw oversized();
  let total = 0;
  return input.map(value => {
    const image = record(value);
    const mimeType = image?.mimeType;
    const data = image?.data;
    if (image?.type !== 'image' || typeof data !== 'string' || data.length === 0 ||
        (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/gif' && mimeType !== 'image/webp')) throw invalid();
    if (data.length > 4 * Math.ceil(maxImageBytes / 3)) throw oversized();
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > maxImageBytes || (total += bytes.length) > maxTotalBytes) throw oversized();
    if (bytes.toString('base64') !== data || !matchesMime(bytes, mimeType)) throw invalid();
    return { type: 'image', mimeType, data };
  });
}
