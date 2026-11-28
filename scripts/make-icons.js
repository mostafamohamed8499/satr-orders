/*
 * Generates the app icons from the store logo (assets/brand/satr-logo.png, taken from satrhijab.store).
 *   npm run icons
 * The icon uses the calligraphy mark only ("HIJAB STORE" is unreadable at icon sizes), in the logo's
 * own colour on a cocoa tile. The logo is only 460px wide, so when it is scaled up the edges are
 * re-sharpened from its alpha (it is a single flat colour, so this recovers crisp edges).
 *
 * Outputs into assets/:
 *   icon.png (1024), icon.icns (mac, via iconutil), icon.ico (win, PNG-compressed entries),
 *   trayTemplate.png / trayTemplate@2x.png (mac menu bar, black on transparent),
 *   tray.png / tray@2x.png (colored, small)
 * and renderer/brand/satr-logo.png (full logo used inside the app).
 */
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');
const LOGO = path.join(ASSETS, 'brand', 'satr-logo.png');

const COCOA = '#2B201B'; // tile
const LOGO_COLOR = '#CEA793'; // the logo's own rose-tan
// "HIJAB STORE" sits in this band of the 460×232 logo; the calligraphy never reaches past x≈135 there.
const TEXT_BAND = { x: 140, y: 164, w: 1000, h: 33 };

const PAGE = `
let MARK = null; // canvas: calligraphy only, cropped to its ink

async function loadMark(b64, band) {
  const img = new Image();
  img.src = 'data:image/png;base64,' + b64;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  g.clearRect(band.x, band.y, band.w, band.h);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
  for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
    if (d[(y * c.width + x) * 4 + 3] > 24) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  MARK = document.createElement('canvas');
  MARK.width = x1 - x0 + 1; MARK.height = y1 - y0 + 1;
  MARK.getContext('2d').drawImage(c, x0, y0, MARK.width, MARK.height, 0, 0, MARK.width, MARK.height);
  return [MARK.width, MARK.height];
}

// The mark at w×h in one flat colour; upscaled edges are re-sharpened from the alpha.
function tinted(w, h, color) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  let src = MARK; // downscale in halves for clean small sizes
  while (src.width / 2 > c.width) {
    const half = document.createElement('canvas');
    half.width = Math.ceil(src.width / 2); half.height = Math.ceil(src.height / 2);
    const hg = half.getContext('2d'); hg.imageSmoothingEnabled = true; hg.imageSmoothingQuality = 'high';
    hg.drawImage(src, 0, 0, half.width, half.height);
    src = half;
  }
  g.drawImage(src, 0, 0, c.width, c.height);
  const up = c.width / MARK.width;
  const id = g.getImageData(0, 0, c.width, c.height);
  const d = id.data;
  for (let i = 0; i < d.length; i += 4) {
    let a = d[i + 3] / 255;
    if (up > 1.15) { const t = Math.min(1, Math.max(0, (a - 0.32) / 0.36)); a = t * t * (3 - 2 * t); }
    d[i + 3] = Math.round(a * 255);
  }
  g.putImageData(id, 0, 0);
  g.globalCompositeOperation = 'source-in';
  g.fillStyle = color;
  g.fillRect(0, 0, c.width, c.height);
  return c;
}

function draw(size, o) {
  const big = size <= 32 ? 8 : 1; // tiny sizes: draw large, then step down
  const S = size * big;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  if (o.bg) {
    const x = S * o.inset, w = S - 2 * x;
    g.fillStyle = o.bg;
    g.beginPath(); g.roundRect(x, x, w, w, w * o.radius); g.fill();
  }
  const box = S * (1 - 2 * o.inset) * o.markScale;
  const k = Math.min(box / MARK.width, (o.maxH || 1) * box / MARK.height);
  const mw = MARK.width * k, mh = MARK.height * k;
  const m = tinted(mw, mh, o.fg);
  g.drawImage(m, (S - mw) / 2, (S - mh) / 2 + S * (o.dy || 0));
  let out = c;
  while (out.width > size) {
    const half = document.createElement('canvas');
    half.width = half.height = out.width / 2;
    const hg = half.getContext('2d'); hg.imageSmoothingEnabled = true; hg.imageSmoothingQuality = 'high';
    hg.drawImage(out, 0, 0, half.width, half.height);
    out = half;
  }
  return out.toDataURL('image/png');
}

// Menu-bar template: mark only, black, wide (2:1) like the logo.
function drawTemplate(h) {
  const w = h * 2;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const pad = Math.max(1, Math.round(h * 0.06));
  const k = Math.min((w - 2 * pad) / MARK.width, (h - 2 * pad) / MARK.height);
  const m = tinted(MARK.width * k, MARK.height * k, '#000');
  c.getContext('2d').drawImage(m, (w - m.width) / 2, (h - m.height) / 2);
  return c.toDataURL('image/png');
}
`;

function style(size, kind) {
  if (kind === 'mac') {
    // macOS grid: 824/1024 tile, ~22.5% corner radius
    if (size <= 32) return { bg: COCOA, fg: LOGO_COLOR, inset: 0.03, radius: 0.22, markScale: 0.94, maxH: 0.9 };
    return { bg: COCOA, fg: LOGO_COLOR, inset: 0.0977, radius: 0.225, markScale: 0.8, dy: -0.01 };
  }
  // windows: tile fills the square
  if (size <= 32) return { bg: COCOA, fg: LOGO_COLOR, inset: 0, radius: 0.18, markScale: 0.96, maxH: 0.9 };
  return { bg: COCOA, fg: LOGO_COLOR, inset: 0.02, radius: 0.2, markScale: 0.82, dy: -0.01 };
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
    await w.webContents.executeJavaScript(PAGE + '; true');
    const dims = await w.webContents.executeJavaScript(
      `loadMark(${JSON.stringify(fs.readFileSync(LOGO).toString('base64'))}, ${JSON.stringify(TEXT_BAND)})`
    );
    console.log('mark size', dims.join('x'));
    const png = async (js) => Buffer.from((await w.webContents.executeJavaScript(js)).split(',')[1], 'base64');
    const render = (size, kind) => png(`draw(${size}, ${JSON.stringify(style(size, kind))})`);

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
    fs.writeFileSync(path.join(ASSETS, 'trayTemplate.png'), await png('drawTemplate(18)'));
    fs.writeFileSync(path.join(ASSETS, 'trayTemplate@2x.png'), await png('drawTemplate(36)'));
    fs.writeFileSync(path.join(ASSETS, 'tray.png'), await render(16, 'win'));
    fs.writeFileSync(path.join(ASSETS, 'tray@2x.png'), await render(32, 'win'));

    // full logo for inside the app
    fs.mkdirSync(path.join(ROOT, 'renderer', 'brand'), { recursive: true });
    fs.copyFileSync(LOGO, path.join(ROOT, 'renderer', 'brand', 'satr-logo.png'));

    console.log('icons written to', ASSETS);
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});
