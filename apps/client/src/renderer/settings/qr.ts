import { encode } from 'uqr';

/**
 * A QR code's dark modules as one SVG path in module units, each row's runs merged, with a two-module quiet zone. uqr
 * (MIT, no dependencies) encodes; error correction M survives a phone camera's glare.
 */
export function qrPath(value: string): { size: number; path: string } {
  const { size, data } = encode(value, { ecc: 'M', border: 2 });
  let path = '';
  data.forEach((row, y) => {
    for (let x = 0; x < size; x++) {
      if (!row[x]) continue;
      let end = x;
      while (end + 1 < size && row[end + 1]) end++;
      path += `M${x} ${y}h${end - x + 1}v1H${x}z`;
      x = end;
    }
  });
  return { size, path };
}
