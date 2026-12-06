// A QR code for a phone camera to read. Dark squares on a light surface in both themes (the qr.*
// tokens), with the quiet zone cameras need around it.
import { useMemo } from 'react';
import { encode } from 'uqr';

const QUIET = 4;

export function QrCode({ value, label }: { value: string; label: string }) {
  const { size, path } = useMemo(() => {
    const { data, size } = encode(value, { ecc: 'M' });
    let path = '';
    data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) path += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { size, path };
  }, [value]);
  const box = size + QUIET * 2;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`${-QUIET} ${-QUIET} ${box} ${box}`}
      shapeRendering="crispEdges"
      className="size-56 shrink-0 rounded-card bg-qr-surface text-qr-module"
    >
      <path d={path} fill="currentColor" />
    </svg>
  );
}
