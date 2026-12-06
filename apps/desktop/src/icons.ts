// Quiet Ink desktop icons derived from the Quokka brand PNG assets and @quokka/tokens.
// Generates the window icon, tray icon (plain + amber Needs you dot), and Windows taskbar overlay
// dot strictly from design tokens (DESIGN 2, 5, 9).
import { nativeImage, type NativeImage } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { theme } from '@quokka/tokens';

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

/** Alpha-blend a crisp anti-aliased circle onto an Electron BGRA bitmap buffer. */
function drawDotBgra(
  bitmap: Buffer,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  rgb: [number, number, number],
  ringRgb?: [number, number, number],
): void {
  const [r, g, b] = rgb;
  const outer = ringRgb ? radius + 1.5 : radius;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (dist > outer + 0.75) continue;
      const idx = (y * width + x) * 4;
      let sr = r;
      let sg = g;
      let sb = b;
      let sa = 0;
      if (dist <= radius - 0.5) {
        sa = 1;
      } else if (dist <= radius + 0.5) {
        sa = radius + 0.5 - dist;
        if (ringRgb) {
          // Blend inner dot edge into outer ring cleanly.
          const [rr, rg, rb] = ringRgb;
          sr = Math.round(r * sa + rr * (1 - sa));
          sg = Math.round(g * sa + rg * (1 - sa));
          sb = Math.round(b * sa + rb * (1 - sa));
          sa = 1;
        }
      } else if (ringRgb && dist <= outer + 0.5) {
        const [rr, rg, rb] = ringRgb;
        sr = rr;
        sg = rg;
        sb = rb;
        sa = Math.max(0, Math.min(1, outer + 0.5 - dist));
      }
      if (sa <= 0) continue;
      const db = bitmap[idx] ?? 0;
      const dg = bitmap[idx + 1] ?? 0;
      const dr = bitmap[idx + 2] ?? 0;
      const da = (bitmap[idx + 3] ?? 0) / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      bitmap[idx] = Math.round((sb * sa + db * da * (1 - sa)) / outA);
      bitmap[idx + 1] = Math.round((sg * sa + dg * da * (1 - sa)) / outA);
      bitmap[idx + 2] = Math.round((sr * sa + dr * da * (1 - sa)) / outA);
      bitmap[idx + 3] = Math.round(outA * 255);
    }
  }
}

export interface DesktopIcons {
  readonly windowIcon: NativeImage;
  readonly trayIdle: NativeImage;
  readonly trayNeedsYou: NativeImage;
  readonly taskbarBadge: NativeImage;
}

export function loadDesktopIcons(assetsDir: string): DesktopIcons {
  const iconFile = join(assetsDir, 'icon.png');
  const monoFile = join(assetsDir, 'monochrome-icon.png');
  const base = existsSync(iconFile)
    ? nativeImage.createFromPath(iconFile)
    : nativeImage.createEmpty();

  const traySource =
    process.platform === 'darwin' && existsSync(monoFile)
      ? nativeImage.createFromPath(monoFile)
      : base;
  const traySize = process.platform === 'darwin' ? 18 : 32;
  const trayIdle = traySource.isEmpty()
    ? traySource
    : traySource.resize({ width: traySize, height: traySize, quality: 'best' });
  if (process.platform === 'darwin' && !trayIdle.isEmpty()) {
    trayIdle.setTemplateImage(true);
  }

  const dotRgb = hexToRgb(theme.color.light['status.needsYou']);
  const ringRgb = hexToRgb(theme.color.light['surface.card']);

  // Tray variant with a quiet amber dot in the top-right corner when Needs you > 0.
  let trayNeedsYou = trayIdle;
  if (!trayIdle.isEmpty()) {
    const size = trayIdle.getSize();
    const raw = Buffer.from(trayIdle.toBitmap());
    const radius = Math.max(3, Math.round(size.width * 0.2));
    drawDotBgra(
      raw,
      size.width,
      size.height,
      size.width - radius - 1,
      radius + 1,
      radius,
      dotRgb,
      ringRgb,
    );
    trayNeedsYou = nativeImage.createFromBitmap(raw, { width: size.width, height: size.height });
  }

  // 16x16 taskbar overlay dot for Windows (DESIGN 2: One count only).
  const badgeSize = 16;
  const badgeBuf = Buffer.alloc(badgeSize * badgeSize * 4);
  drawDotBgra(badgeBuf, badgeSize, badgeSize, 8, 8, 5.5, dotRgb, ringRgb);
  const taskbarBadge = nativeImage.createFromBitmap(badgeBuf, {
    width: badgeSize,
    height: badgeSize,
  });

  return {
    windowIcon: base,
    trayIdle,
    trayNeedsYou,
    taskbarBadge,
  };
}
