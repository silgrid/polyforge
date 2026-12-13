import { useMemo } from 'react';
import { qrPath } from '@polyforge/ui/settings/read';

/** A link as a QR code for a phone to scan: black on white in either theme, as cameras read it best. */
export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
  const { size, path } = useMemo(() => qrPath(value), [value]);
  return <svg className={className} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
    <rect width={size} height={size} fill="#fff" />
    <path d={path} fill="#000" />
  </svg>;
}
