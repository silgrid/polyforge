import { matchesMime, type Mime } from '@polyforge/contract/host';
import { failure } from '@polyforge/kernel';

const maxImages = 4;
const maxImageBytes = 2 * 1024 * 1024;
const maxTotalBytes = 4 * 1024 * 1024;
export const maxSessionCommandBytes = 6 * 1024 * 1024;

export function readImages(input: unknown): { type: 'image'; mimeType: Mime; data: string }[] {
  if (input === undefined) return [];
  const invalid = () => failure(400, '图片无效，请选择 PNG、JPEG、GIF 或 WebP。', { accepted: false });
  const oversized = () => failure(413, '最多发送 4 张图片，单张不超过 2 MiB，合计不超过 4 MiB。', { accepted: false });
  if (!Array.isArray(input)) throw invalid();
  if (input.length > maxImages) throw oversized();
  let total = 0;
  return input.map(value => {
    const image = value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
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
