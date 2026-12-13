/** Inherited by background servers so preview discovery can name the session or terminal. */
export const sessionMarker = 'PF_STATION_SESSION';

export type Mime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export function matchesMime(bytes: Buffer, mimeType: Mime): boolean {
  switch (mimeType) {
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case 'image/jpeg': return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'));
    case 'image/webp': return bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  }
}
