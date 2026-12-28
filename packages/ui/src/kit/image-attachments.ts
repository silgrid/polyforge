import { messageImageLimits, type ImageAttachment } from '@polyforge/contract';

export type AttachedImage = Pick<ImageAttachment, 'mimeType' | 'data'>;

export const imageLimits = {
  ...messageImageLimits,
  text: '最多发送 4 张图片，单张不超过 2 MB，合计不超过 4 MB。',
} as const;
export const invalidImageText = '图片无效，请选择 PNG、JPEG、GIF 或 WebP。';
const readFailed = '无法读取图片，请重试。';

export function checkImageLimits(current: readonly { size: number }[], added: readonly { size: number }[]): void {
  const total = [...current, ...added].reduce((sum, image) => sum + image.size, 0);
  if (current.length + added.length > imageLimits.count || total > imageLimits.totalBytes
    || added.some(image => image.size > imageLimits.bytes)) throw new Error(imageLimits.text);
}

/** Synchronously, in the paste event: the clipboard is empty after it. */
export function pastedFiles(clipboard: DataTransfer): File[] {
  const files = Array.from(clipboard.files);
  if (files.length) return files;
  return Array.from(clipboard.items, item => item.kind === 'file' ? item.getAsFile() : null).filter(file => file !== null);
}

export function imageMime(data: string): ImageAttachment['mimeType'] | undefined {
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

export type PreparedImage = AttachedImage & { size: number; name: string };

const mostPixels = 2048 * 2048;
const plainBytes = 500 * 1024;
const quality = 0.9;
// Chromium answers a longer canvas with a WebP only that long, not with a failure.
const webpSide = 16383;

const encode = (canvas: HTMLCanvasElement, type: string) =>
  new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, quality));

/** Safari answers a PNG where it cannot write WebP. */
async function redraw(picture: ImageBitmap, scale: number): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(picture.width * scale));
  canvas.height = Math.max(1, Math.round(picture.height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error(readFailed);
  context.imageSmoothingQuality = 'high';
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  let copy = Math.max(canvas.width, canvas.height) > webpSide ? null : await encode(canvas, 'image/webp');
  if (copy?.type !== 'image/webp') {
    context.globalCompositeOperation = 'destination-over';
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    copy = await encode(canvas, 'image/jpeg');
  }
  if (!copy) throw new Error(readFailed);
  return copy;
}

export async function shrinkImage(file: File): Promise<PreparedImage> {
  const name = file.name || '粘贴的图片';
  const type = imageMime(await readBase64(file.slice(0, 12)));
  let sent: Blob = file;
  if (type !== 'image/gif') {
    if (!type && (!file.type.startsWith('image/') || file.type === 'image/svg+xml')) throw new Error(invalidImageText);
    const picture = await createImageBitmap(file).catch(() => {
      throw new Error(`浏览器打不开「${name}」：文件已损坏，或格式不支持。请换成 PNG 或 JPEG。`);
    });
    try {
      const scale = Math.min(1, Math.sqrt(mostPixels / (picture.width * picture.height)));
      if (!type || scale < 1 || file.size > plainBytes) {
        const copy = await redraw(picture, scale);
        if (!type || copy.size < file.size) sent = copy;
      }
    } finally { picture.close(); }
  }
  const data = await readBase64(sent);
  return { mimeType: imageMime(data)!, data, size: sent.size, name };
}
