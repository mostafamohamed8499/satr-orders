/*
 * Generates the app icons from the "ستر" wordmark (IBM Plex Sans Arabic Bold, bundled in renderer/fonts).
 *   npx electron scripts/make-icons.js
 * Outputs into assets/:
 *   icon.png (1024), icon.icns (mac, via iconutil), icon.ico (win, PNG-compressed entries),
 *   trayTemplate.png / trayTemplate@2x.png (mac menu bar, black on transparent),
 *   tray.png / tray@2x.png (windows tray fallback, colored).
 */
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');
const FONT = path.join(ROOT, 'renderer', 'fonts', 'plex-arabic-700.woff2');
const COCOA = '#2B201B';
const BLUSH = '#F4E7E0';

// Runs inside the page: draws one icon and returns a PNG data URL.
const DRAW = `
async function draw(size, opts) {
  if (opts.supersample) {
    // tiny sizes: draw at 8x and step down by halves — smoother than hinting the font at 16px
    let big = paint(size * 8, { ...opts, pad: (opts.pad || 0) * 8, thicken: (opts.thicken || 0) * 8 });
    while (big.width > size) {
      const half = document.createElement('canvas');
      half.width = half.height = big.width / 2;
      const hg = half.getContext('2d');
      hg.imageSmoothingEnabled = true;
      hg.imageSmoothingQuality = 'high';
      hg.drawImage(big, 0, 0, half.width, half.height);
      big = half;
    }
    return big.toDataURL('image/png');
  }
  return paint(size, opts).toDataURL('image/png');
}
function paint(size, opts) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const { bg, fg, inset, radius, textScale, pad = 0, thicken = 0 } = opts;
  if (bg) {
    const x = size * inset, w = size - 2 * x, r = w * radius;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect(x, x, w, w, r);
    g.fill();
  }
  // Fit the wordmark: widest it can be inside the tile, then centre on its real ink box.
  const box = size * (1 - 2 * inset) - 2 * pad;
  let fs = box;
  g.direction = 'rtl';
  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';
  for (;;) {
    g.font = '700 ' + fs + 'px SatrIcon';
    const m = g.measureText('ستر');
    const w = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
    const h = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
    if (w + thicken <= box * textScale && h + thicken <= box * textScale * 0.95) break;
    fs -= Math.max(0.5, fs * 0.01);
  }
  const m = g.measureText('ستر');
  const inkW = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
  const inkH = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
  const cx = size / 2 + (m.actualBoundingBoxLeft - m.actualBoundingBoxRight) / 2;
  const cy = size / 2 + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
  g.fillStyle = fg;
  g.fillText('ستر', cx, cy);
  if (thicken) {
    // small sizes: a thin outline in the same colour makes the strokes heavier and crisper
    g.strokeStyle = fg;
    g.lineWidth = thicken;
    g.lineJoin = 'round';
    g.strokeText('ستر', cx, cy);
  }
  return c;
}`;

// Small sizes get a bigger wordmark and almost no inset so the letters stay readable.
function style(size, kind) {
  if (kind === 'template') return { bg: null, fg: '#000', inset: 0, radius: 0, textScale: 1, pad: 1, thicken: size * 0.04, supersample: true };
  if (kind === 'mac') {
    // macOS Big Sur grid: 824/1024 tile, ~22.5% corner radius
    if (size <= 16) return { bg: BLUSH, fg: COCOA, inset: 0, radius: 0.22, textScale: 1, pad: 0.5, thicken: 0.9, supersample: true };
    if (size <= 32) return { bg: BLUSH, fg: COCOA, inset: 0.03, radius: 0.22, textScale: 0.94, thicken: 1.2, supersample: true };
    return { bg: BLUSH, fg: COCOA, inset: 0.0977, radius: 0.225, textScale: 0.72 };
  }
  // windows: tile fills the square
  if (size <= 16) return { bg: BLUSH, fg: COCOA, inset: 0, radius: 0.18, textScale: 1, pad: 0.5, thicken: 0.9, supersample: true };
  if (size <= 32) return { bg: BLUSH, fg: COCOA, inset: 0, radius: 0.18, textScale: 0.94, thicken: 1.2, supersample: true };
  return { bg: BLUSH, fg: COCOA, inset: 0.02, radius: 0.2, textScale: 0.74 };
}

/** ICO with PNG-compressed images (supported since Windows Vista). */
function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach(({ size, png }, i) => {
    const o = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, o);
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1);
    dir.writeUInt8(0, o + 2);
    dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

app.whenReady().then(async () => {
  try {
    const w = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
    await w.loadURL('data:text/html,<html><body></body></html>');
    const fontB64 = fs.readFileSync(FONT).toString('base64');
    await w.webContents.executeJavaScript(`
      (async () => {
        const f = new FontFace('SatrIcon', 'url(data:font/woff2;base64,${fontB64})', { weight: '700' });
        await f.load(); document.fonts.add(f); return true;
      })()`);
    await w.webContents.executeJavaScript(DRAW + '; window.draw = draw; true');
    const render = async (size, kind) => {
      const url = await w.webContents.executeJavaScript(`draw(${size}, ${JSON.stringify(style(size, kind))})`);
      return Buffer.from(url.split(',')[1], 'base64');
    };

    // mac .icns via iconutil
    const iconset = fs.mkdtempSync(path.join(os.tmpdir(), 'satr-')) + '/icon.iconset';
    fs.mkdirSync(iconset);
    for (const s of [16, 32, 128, 256, 512]) {
      fs.writeFileSync(`${iconset}/icon_${s}x${s}.png`, await render(s, 'mac'));
      fs.writeFileSync(`${iconset}/icon_${s}x${s}@2x.png`, await render(s * 2, 'mac'));
    }
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(ASSETS, 'icon.icns')]);
    fs.writeFileSync(path.join(ASSETS, 'icon.png'), await render(1024, 'mac'));

    // windows .ico
    const ico = [];
    for (const s of [16, 20, 24, 32, 40, 48, 64, 128, 256]) ico.push({ size: s, png: await render(s, 'win') });
    fs.writeFileSync(path.join(ASSETS, 'icon.ico'), buildIco(ico));

    // tray icons
    fs.writeFileSync(path.join(ASSETS, 'trayTemplate.png'), await render(18, 'template'));
    fs.writeFileSync(path.join(ASSETS, 'trayTemplate@2x.png'), await render(36, 'template'));
    fs.writeFileSync(path.join(ASSETS, 'tray.png'), await render(16, 'win'));
    fs.writeFileSync(path.join(ASSETS, 'tray@2x.png'), await render(32, 'win'));

    // preview sheet for review
    fs.writeFileSync(path.join(ASSETS, '..', 'test', 'out', 'icon-16.png'), await render(16, 'mac'));
    console.log('icons written to', ASSETS);
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});
