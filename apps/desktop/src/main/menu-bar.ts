/**
 * The item's 16 pt template image at `scale` as a BGRA bitmap (premultiplied; nativeImage.createFromBitmap): the P of
 * apps/brand/icon-small.svg, a stem and a ring, black with alpha, which macOS tints for the menu bar. Drawn here so the
 * package needs no image file.
 */
export function menuBarIcon(scale: number): { width: number; height: number; bitmap: Buffer } {
  const size = 16 * scale;
  const bitmap = Buffer.alloc(size * size * 4);
  // The master's own numbers, its P centred and 14 pt tall.
  const unit = 81 / 14;
  const inP = (x: number, y: number) => {
    const u = (x - 8) * unit + 60.5, v = (y - 8) * unit + 58;
    return Math.hypot(u - 36, v - Math.min(92, Math.max(24, v))) <= 6.5 || Math.abs(Math.hypot(u - 65.5, v - 45) - 21) <= 5;
  };
  const samples = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) if (inP((x + (sx + 0.5) / samples) / scale, (y + (sy + 0.5) / samples) / scale)) covered++;
      }
      bitmap[(y * size + x) * 4 + 3] = Math.round(covered / (samples * samples) * 255);
    }
  }
  return { width: size, height: size, bitmap };
}
