/**
 * The item's 16 pt template image at `scale` as a BGRA bitmap (premultiplied; nativeImage.createFromBitmap): a ring
 * around a dot, black with alpha, which macOS tints for the menu bar. Drawn here so the package needs no image file.
 */
export function menuBarIcon(scale: number): { width: number; height: number; bitmap: Buffer } {
  const size = 16 * scale;
  const bitmap = Buffer.alloc(size * size * 4);
  const centre = 8;
  const inRing = (d: number) => d <= 7 && d >= 5.3;
  const samples = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const d = Math.hypot((x + (sx + 0.5) / samples) / scale - centre, (y + (sy + 0.5) / samples) / scale - centre);
          if (inRing(d) || d <= 2.4) covered++;
        }
      }
      bitmap[(y * size + x) * 4 + 3] = Math.round(covered / (samples * samples) * 255);
    }
  }
  return { width: size, height: size, bitmap };
}
