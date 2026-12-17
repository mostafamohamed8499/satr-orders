'use strict';
const { app, BrowserWindow, ipcMain, Notification, dialog, shell, Tray, Menu, nativeImage, clipboard, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const APP_ID = 'store.satrhijab.orders';

// Windows: notifications only show (and route clicks back) when the AppUserModelID matches the installer's.
if (IS_WIN) app.setAppUserModelId(APP_ID);

// One running copy only: a second launch just brings the existing window forward
// (otherwise two copies would both sync and both notify).
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const settings = require('./src/main/settings');
const { ShopifyClient, cairoToday } = require('./src/main/shopify');
const { OrderSync } = require('./src/main/sync');
const { backupHint, folderFor, copyBackups } = require('./src/main/backupFolder');
const { ensureLoginDefault } = require('./src/main/loginItem');
const { markShipped } = require('./src/main/shipping');
const { buildBlackHorseWorkbook } = require('./src/main/bhExport');
const O = require('./src/shared/orders');
const { parseAreas } = require('./src/shared/areas');
const L = require('./src/shared/lifecycle');
const { readFirstSheet, writeWorkbook } = require('./src/main/xlsx');
const { Accounting, errorMessage: acctErrorMessage } = require('./src/main/accounting');
const { Books } = require('./src/main/books');
const I = require('./src/shared/i18n');
const { t } = I;
I.setDictionary(require('./src/shared/strings-en'), require('./src/shared/strings-en').HTML);

const ASSETS = path.join(__dirname, 'assets');
const AREAS = JSON.parse(fs.readFileSync(path.join(ASSETS, 'areas.json'), 'utf8'));
const AREA_SET = new Set(AREAS);
parseAreas(AREAS); // validate format at startup

let win = null;
let tray = null;
let client = null;
let sync = null;
let quitting = false; // true only when the user really quits (tray / Cmd+Q / installer)
let lastStatus = null;
let accounting = null; // Supabase accounting (created when the app is ready)
let books = null; // the books service (src/main/books.js), created with accounting
const liveNotifications = new Set(); // keep references so click handlers aren't garbage-collected
// Windows toasts read the icon with the OS, which can't look inside app.asar → use the unpacked copy.
const ICON_PNG = path.join(ASSETS, 'icon.png').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// Light / dark / follow the system, from Settings. Also makes native menus and dialogs match.
function applyTheme() {
  const theme = settings.load().theme;
  nativeTheme.themeSource = settings.THEMES.includes(theme) ? theme : 'system';
  if (win && !win.isDestroyed()) win.setBackgroundColor(windowBackground());
}
const windowBackground = () => (nativeTheme.shouldUseDarkColors ? '#171311' : '#f7f0ec');

function createWindow({ show = true } = {}) {
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    title: 'Satr Orders',
    show,
    autoHideMenuBar: !IS_MAC, // Windows: hide the default English File/Edit/View bar
    icon: IS_MAC ? undefined : path.join(ASSETS, IS_WIN ? 'icon.ico' : 'icon.png'),
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false, // keep the 15 s sync + chime working while hidden
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Never let the app window navigate away or open arbitrary windows.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Closing the window only hides it; the app keeps syncing in the background.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (IS_MAC && app.dock) app.dock.hide();
  });
}

/** Bring the window back (from tray, dock, notification or a second launch). */
function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (IS_MAC && app.dock) app.dock.show();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (IS_MAC) app.focus({ steal: true });
}

function quitApp() {
  quitting = true;
  app.quit();
}

// ---------------- tray / menu bar ----------------
function trayImage() {
  if (IS_MAC) {
    // Template image: macOS tints it for light/dark menu bars (uses @2x automatically).
    const img = nativeImage.createFromPath(path.join(ASSETS, 'trayTemplate.png'));
    img.setTemplateImage(true);
    return img;
  }
  return nativeImage.createFromPath(path.join(ASSETS, IS_WIN ? 'icon.ico' : 'tray.png'));
}

function syncLabel() {
  if (!settings.isConfigured()) return t('مش متصل — كمّل الإعدادات');
  if (!lastStatus) return t('جاري المزامنة…');
  const time = new Date(lastStatus.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return lastStatus.ok ? t('آخر مزامنة {time} · {count} أوردر', { time, count: lastStatus.count }) : t('خطأ في المزامنة ({time})', { time });
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setToolTip(`Satr Orders — ${syncLabel()}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: syncLabel(), enabled: false },
      { type: 'separator' },
      { label: t('فتح البرنامج'), click: showWindow },
      {
        label: t('مزامنة الآن'),
        enabled: settings.isConfigured(),
        click: async () => {
          if (sync) await sync.pollOnce();
        },
      },
      { type: 'separator' },
      { label: t('خروج من {app}', { app: 'Satr Orders' }), click: quitApp },
    ])
  );
}

function createTray() {
  tray = new Tray(trayImage());
  updateTrayMenu();
  // Windows: left-click opens the window; right-click shows the menu (set via setContextMenu).
  if (!IS_MAC) tray.on('click', showWindow);
  tray.on('double-click', showWindow);
}

function notifyNewOrder(o) {
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title: t('أوردر جديد {name}', { name: o.name }),
    body: `${o.customerName || ''} — ${O.money(o.total)}${o.city ? ' — ' + o.city : ''}`,
    silent: false,
    icon: IS_MAC ? undefined : ICON_PNG,
  });
  liveNotifications.add(n);
  const forget = () => liveNotifications.delete(n);
  n.on('click', () => {
    forget();
    showWindow();
    // the renderer may still be loading if the window was just re-created
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => send('orders:open', o.id));
    else send('orders:open', o.id);
  });
  n.on('close', forget);
  n.on('failed', forget);
  n.show();
}

function startSync() {
  if (sync) sync.stop();
  client = new ShopifyClient(() => settings.load());
  let domain = '';
  try { domain = client.domain(); } catch { domain = ''; }
  sync = new OrderSync(client, app.getPath('userData'), () => domain);
  sync.on('updated', (orders) => { send('orders:updated', orders); scheduleBooks(); });
  sync.on('status', (s) => {
    lastStatus = s;
    send('sync:status', s);
    updateTrayMenu();
    // Keep the free Supabase project awake while the app is in use (rate-limited inside).
    if (s.ok && accounting) accounting.ping().catch(() => {});
  });
  sync.on('new-orders', (orders) => {
    orders.forEach(notifyNewOrder);
    send('orders:new', orders.map((o) => o.id));
  });
  lastStatus = null;
  updateTrayMenu();
  if (settings.isConfigured()) sync.start();
}

/** Wraps IPC handlers so errors come back as { ok:false, error } instead of rejecting. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      console.error(channel, err);
      return { ok: false, error: err.message || String(err) };
    }
  });
}

const requireId = (id) => {
  if (typeof id !== 'string' || !id.startsWith('gid://shopify/Order/')) throw new Error(t('رقم أوردر غير صالح'));
  return id;
};

// ---------------- settings ----------------
handle('settings:get', () => settings.publicView());
handle('settings:save', async (partial) => {
  const before = settings.load();
  const domainChanged = partial.storeDomain && partial.storeDomain !== before.storeDomain;
  settings.save(partial);
  if ('theme' in partial) applyTheme();
  if ('language' in partial) { I.setLang(settings.load().language); updateTrayMenu(); }
  if (domainChanged && sync) sync.reset();
  startSync();
  return settings.publicView();
});
handle('settings:test', async () => {
  const c = new ShopifyClient(() => settings.load());
  return c.shopInfo();
});

// ---------------- orders ----------------
handle('orders:list', () => sync.list());
// Orders from before this device's first sync (also runs by itself once, see sync.js).
handle('orders:backfill', async () => {
  await sync.pollOnce();
  const r = await sync.backfill();
  if (r.dropped) throw new Error(t('المزامنة اتوقفت في النص. جرّب تاني.'));
  return r;
});
handle('orders:refresh', async () => { await sync.pollOnce(); return sync.list(); });
handle('areas:list', () => AREAS);

// Every change goes to Shopify first; the UI gets the order only after Shopify confirms (re-read).
handle('orders:markDeposit', async (id, amount, wallet) => {
  requireId(id);
  if (wallet && !['cash', 'vodafone_cash', 'bank'].includes(wallet)) throw new Error(t('اختار المحفظة'));
  // Which wallet the deposit arrived in (for the books) is written before the tag, so the sync
  // that sees the tag already knows the wallet. A lower amount corrects a typo (old tag removed).
  await client.setDeposit(await client.order(id), amount, wallet);
  return sync.refresh(id);
});
handle('orders:markShipped', async (id) => {
  requireId(id);
  await client.addTags(id, ['shipped']);
  return sync.refresh(id);
});
// Several at once (after an export, or selected in the list): only exported orders not shipped yet.
handle('orders:markShippedMany', (ids) => {
  if (!Array.isArray(ids) || !ids.length) throw new Error(t('اختار أوردر واحد على الأقل'));
  ids.forEach(requireId);
  return markShipped(client, sync, ids);
});
// ---------------- after shipping: delivered / returned / return received / settled ----------------
/** Shopify-first, like every other write: re-read the orders, check each one may move, write, re-read. */
async function applyLifecycle(ids, action, payload = {}) {
  if (!Array.isArray(ids) || !ids.length) throw new Error(t('اختار أوردر واحد على الأقل'));
  ids.forEach(requireId);
  if (!L.ACTIONS.includes(action)) throw new Error(t('إجراء مش معروف'));
  let plan;
  try {
    plan = L.planAction(action, payload);
  } catch (e) {
    throw new Error(t(e.message));
  }
  const fresh = await client.ordersByIds(ids);
  sync.upsert(fresh);
  const byId = new Map(fresh.map((o) => [o.id, o]));
  const done = [];
  const skipped = [];
  const restockErrors = [];
  let restockedPieces = 0;
  for (const id of ids) {
    const o = byId.get(id);
    if (!o) { skipped.push({ name: id.split('/').pop(), reason: t('مش موجود') }); continue; }
    const why = L.blockReason(o, action);
    if (why) { skipped.push({ name: o.name, reason: t(why) }); continue; }
    try {
      await client.applyLifecycle(id, plan);
      done.push(o);
    } catch (e) {
      skipped.push({ name: o.name, reason: e.message });
      continue;
    }
    if (action === 'returnReceived' && payload.restock) {
      try {
        restockedPieces += (await client.restockOrder(id)).pieces;
      } catch (e) {
        restockErrors.push({ name: o.name, reason: e.message });
      }
    }
  }
  if (done.length) sync.upsert(await client.ordersByIds(done.map((o) => o.id)));
  return { done: done.map((o) => o.name), skipped, restockedPieces, restockErrors };
}

handle('lifecycle:apply', (ids, action, payload) => applyLifecycle(ids, action, payload));

// Older orders (outside the synced window) asked for by number, e.g. from a courier statement.
handle('orders:byNumbers', async (numbers) => {
  if (!Array.isArray(numbers) || !numbers.length) return [];
  const found = await client.ordersByNumbers(numbers.slice(0, 500));
  sync.upsert(found);
  return found;
});

// Put returned pieces back in stock for orders already received back (retry after a failure).
handle('lifecycle:restock', async (ids) => {
  if (!Array.isArray(ids) || !ids.length) throw new Error(t('اختار أوردر واحد على الأقل'));
  ids.forEach(requireId);
  const fresh = await client.ordersByIds(ids);
  let pieces = 0;
  const errors = [];
  for (const o of fresh) {
    if (!L.stateOf(o).returnReceived) { errors.push({ name: o.name, reason: t('المرتجع لسه ما اتستلمش') }); continue; }
    try {
      pieces += (await client.restockOrder(o.id)).pieces;
    } catch (e) {
      errors.push({ name: o.name, reason: e.message });
    }
  }
  sync.upsert(await client.ordersByIds(ids));
  return { pieces, errors };
});

// Courier statement: pick the file here, parse and match in the renderer (shared lifecycle.js).
handle('statement:open', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: t('كشف حساب شركة الشحن'),
    properties: ['openFile'],
    filters: [{ name: 'Excel / CSV', extensions: ['xlsx', 'csv'] }],
  });
  if (canceled || !filePaths || !filePaths[0]) return null;
  const file = filePaths[0];
  const buf = fs.readFileSync(file);
  let table;
  if (/\.csv$/i.test(file)) table = L.parseCsv(buf.toString('utf8'));
  else if (/\.xlsx$/i.test(file)) table = await readFirstSheet(buf);
  else throw new Error(t('الملف لازم يكون xlsx أو csv'));
  return { fileName: path.basename(file), table };
});

// Settle the orders confirmed from a statement; orders only marked shipped are marked delivered first.
handle('statement:settle', async (items, date, ref) => {
  if (!Array.isArray(items) || !items.length) throw new Error(t('مفيش أوردرات متطابقة للتحصيل'));
  const toDeliver = items.filter((i) => i.needsDelivered).map((i) => i.id);
  const skipped = [];
  if (toDeliver.length) skipped.push(...(await applyLifecycle(toDeliver, 'delivered')).skipped);
  const res = await applyLifecycle(items.map((i) => i.id), 'settled', { date, ref });
  return { done: res.done, skipped: [...skipped, ...res.skipped] };
});

// Excel reports of returns / settlements for a date range (rows built by lifecycle.js).
handle('reports:export', async (kind, from, to) => {
  const orders = sync.list();
  const report = kind === 'settlements' ? L.settlementsReport(orders, from, to) : L.returnsReport(orders, from, to);
  if (!report.rows.length) throw new Error(t('مفيش بيانات في الفترة دي'));
  const title = kind === 'settlements' ? t('التحصيل') : t('المرتجعات');
  const tr = (v) => (typeof v === 'string' ? t(v) : v);
  const headers = report.headers.map((h) => t(h));
  const rows = report.rows.map((r) => r.map((v, i) => (report.headers[i] === 'السبب' || report.headers[i] === 'رجع للمخزون' ? tr(v) : v)));
  const span = [from || '…', to || '…'].join('_');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title,
    defaultPath: path.join(app.getPath('downloads'), `${kind === 'settlements' ? 'Settlements' : 'Returns'}-${span}.xlsx`),
    filters: [{ name: 'Excel', extensions: ['xlsx'] }],
  });
  if (canceled || !filePath) return null;
  const outPath = /\.xlsx$/i.test(filePath) ? filePath : filePath + '.xlsx';
  try {
    fs.writeFileSync(outPath, await writeWorkbook([{ name: title, headers, rows, rtl: !I.isEn() }]));
  } catch (e) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw new Error(t('مش قادر أحفظ الملف — غالباً مفتوح في Excel. اقفله أو اختار اسم تاني وجرّب تاني.'));
    throw e;
  }
  shell.showItemInFolder(outPath);
  return { file: outPath, count: rows.length };
});

handle('orders:setArea', async (id, area) => {
  requireId(id);
  if (!AREA_SET.has(area)) throw new Error(t('المنطقة لازم تكون من قائمة بلاك هورس بالظبط'));
  await client.setBhArea(id, area);
  return sync.refresh(id);
});

// ---------------- WhatsApp ----------------
handle('whatsapp:open', async (id) => {
  requireId(id);
  const o = sync.orders.get(id) || (await sync.refresh(id));
  const phone = O.intlPhone(o.phone);
  if (!/^\d{10,15}$/.test(phone)) throw new Error(t('رقم موبايل العميل مش صالح'));
  const s = settings.load();
  const text = O.whatsappMessage(o, s);
  // Always copy the message too, so it can be pasted if WhatsApp opens without it.
  clipboard.writeText(text);
  let url = O.whatsappUrl(o, s);
  // Windows hands URLs to the shell (ShellExecute), which can't take very long ones; the encoded
  // Arabic message is several thousand characters. Open the chat only and rely on the clipboard.
  const tooLong = IS_WIN && url.length > 2000;
  if (tooLong) url = `https://wa.me/${phone}`;
  await shell.openExternal(url);
  return { copied: true, textInLink: !tooLong };
});

// ---------------- labels ----------------
let logoCache = null;
function logoDataUrl() {
  if (logoCache === null) {
    try {
      logoCache = 'data:image/png;base64,' + fs.readFileSync(path.join(ASSETS, 'brand', 'satr-logo.png')).toString('base64');
    } catch {
      logoCache = ''; // label falls back to the text brand
    }
  }
  return logoCache;
}
handle('labels:print', async (ids) => {
  if (!Array.isArray(ids) || !ids.length) throw new Error(t('اختار أوردر واحد على الأقل'));
  ids.forEach(requireId);
  const fresh = await client.ordersByIds(ids);
  sync.upsert(fresh);
  const date = new Date().toLocaleDateString('ar-EG', { year: 'numeric', month: 'long', day: 'numeric' });
  const html = O.labelsDocument(fresh, { ...settings.load(), logoDataUrl: logoDataUrl() }, date);
  const file = path.join(app.getPath('temp'), `satr-labels-${Date.now()}.html`);
  fs.writeFileSync(file, html, 'utf8');
  const w = new BrowserWindow({
    width: 1200,
    height: 850,
    title: 'بوالص الشحن',
    icon: IS_MAC ? undefined : path.join(ASSETS, IS_WIN ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true, // Windows: no File/Edit/View bar over the labels
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.on('closed', () => fs.unlink(file, () => {}));
  await w.loadFile(file);
  return fresh.length;
});

// ---------------- Black Horse export ----------------
handle('bh:export', async (rows) => {
  if (!Array.isArray(rows) || !rows.length) throw new Error(t('اختار أوردرات للتصدير'));
  rows.forEach((r) => requireId(r.id));

  // 1) Re-query Shopify right now and drop anything already exported (maybe from another device).
  const fresh = await client.ordersByIds(rows.map((r) => r.id));
  sync.upsert(fresh);
  const byId = new Map(fresh.map((o) => [o.id, o]));

  const skipped = [];
  let ready = rows.filter((r) => {
    const o = byId.get(r.id);
    if (!o) { skipped.push(t('{name} (مش موجود)', { name: r.name })); return false; }
    if (o.tags.some((t) => t.toLowerCase() === 'bh-exported')) { skipped.push(t('{name} (اتصدّر قبل كده)', { name: o.name })); return false; }
    if (o.cancelledAt) { skipped.push(t('{name} (ملغي)', { name: o.name })); return false; }
    return true;
  });
  if (!ready.length) return { file: null, exported: [], skipped };

  // Block the export if any remaining row is missing an area / phone, and say which ones.
  const problems = O.exportProblems(ready, byId, AREA_SET);
  if (problems.length) throw new Error(t('صلّح الأوردرات دي الأول:') + '\n' + problems.map((p) => `${p.name}: ${p.issues.map((x) => t(x)).join(I.isEn() ? ', ' : '، ')}`).join('\n'));

  // 2) Ask where to save before touching Shopify, so "cancel" changes nothing.
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: t('حفظ شيت بلاك هورس'),
    defaultPath: path.join(app.getPath('downloads'), `BlackHorse-${stamp}.xlsx`),
    filters: [{ name: 'Excel', extensions: ['xlsx'] }],
  });
  if (canceled || !filePath) return { file: null, exported: [], skipped, canceled: true };
  const outPath = /\.xlsx$/i.test(filePath) ? filePath : filePath + '.xlsx';

  const template = fs.readFileSync(path.join(ASSETS, 'UploadOrders.xlsx'));
  const s = settings.load();
  const toSheetRows = (list) =>
    list.map((r) => {
      const o = byId.get(r.id);
      return {
        code: Number(O.orderNumber(o)) || O.orderNumber(o),
        sender: s.senderName,
        name: r.recipient || o.customerName,
        phone: O.localPhone(r.phone || o.phone),
        notes: r.notes || '',
        area: r.area,
        address: r.address || [O.fullAddress(o), o.city].filter(Boolean).join('، '),
        content: r.content || O.itemsSummary(o),
        qty: Number(O.toLatinDigits(r.qty)) || O.pieceCount(o),
        value: Number(O.toLatinDigits(r.value)),
      };
    });
  const writeSheet = async (list) => {
    try {
      fs.writeFileSync(outPath, await buildBlackHorseWorkbook(template, toSheetRows(list)));
    } catch (e) {
      // Windows: EBUSY/EPERM when a file with that name is open in Excel.
      if (['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) {
        throw new Error(t('مش قادر أحفظ الملف — غالباً مفتوح في Excel. اقفله أو اختار اسم تاني وجرّب تاني.'));
      }
      throw e;
    }
  };

  // 3) Write the file first: if the disk/Excel refuses, nothing has been tagged yet.
  await writeSheet(ready);

  // 4) Save the chosen area on each order (metafield satr.bh_area) when it changed.
  for (const r of ready) {
    const o = byId.get(r.id);
    if (o.bhArea !== r.area) await client.setBhArea(r.id, r.area);
  }

  // 5) Tag bh-exported; only orders Shopify confirmed stay in the sheet.
  const tagged = [];
  for (const r of ready) {
    try {
      await client.addTags(r.id, ['bh-exported']);
      tagged.push(r);
    } catch (e) {
      skipped.push(`${r.name} (${e.message})`);
    }
  }
  if (tagged.length !== ready.length) {
    if (tagged.length) await writeSheet(tagged);
    else fs.rmSync(outPath, { force: true });
  }
  ready = tagged;
  if (!ready.length) return { file: null, exported: [], skipped };

  // 6) Refresh the mirror from Shopify.
  sync.upsert(await client.ordersByIds(ready.map((r) => r.id)));
  shell.showItemInFolder(outPath);
  // For the «اتشحنت؟» question: not the ones already marked shipped before this export.
  const toShip = ready.filter((r) => O.awaitingShip({ ...byId.get(r.id), tags: [...byId.get(r.id).tags, 'bh-exported'] }));
  return { file: outPath, exported: ready.map((r) => r.name), toShip: toShip.map((r) => ({ id: r.id, name: r.name })), skipped };
});

// ---------------- message orders (Phase 2) ----------------
handle('products:list', () => client.products());

handle('orders:createMessageOrder', async (form) => {
  const qty = (v) => Math.floor(Number(O.toLatinDigits(v)));
  const lines = (form.lines || []).filter((l) => l.variantId && qty(l.quantity) > 0);
  if (!lines.length) throw new Error(t('ضيف منتج واحد على الأقل'));
  for (const k of ['name', 'phone', 'address', 'city', 'provinceCode']) {
    if (!String(form[k] || '').trim()) throw new Error(t('كمّل بيانات العميل (الاسم، الموبايل، العنوان، المدينة، المحافظة)'));
  }
  const phoneLocal = O.localPhone(form.phone);
  if (!/^01\d{9}$/.test(phoneLocal)) throw new Error(t('رقم الموبايل لازم يكون 11 رقم ويبدأ بـ 01'));
  const depositRaw = O.toLatinDigits(form.deposit).trim();
  const deposit = depositRaw === '' ? 0 : Number(depositRaw);
  if (!Number.isFinite(deposit) || deposit < 0) throw new Error(t('مبلغ العربون المدفوع غلط'));
  const shippingRaw = O.toLatinDigits(form.shipping).trim();
  const shipping = shippingRaw === '' ? 0 : Number(shippingRaw);
  if (!Number.isFinite(shipping) || shipping < 0) throw new Error(t('سعر الشحن غلط'));
  const [firstName, ...rest] = String(form.name).trim().split(/\s+/);
  const address = {
    firstName,
    lastName: rest.join(' ') || '-',
    address1: O.toLatinDigits(String(form.address).trim()),
    city: O.toLatinDigits(String(form.city).trim()),
    provinceCode: String(form.provinceCode).trim(),
    countryCode: 'EG',
    phone: '+2' + phoneLocal,
  };
  const tags = ['whatsapp-order'];
  if (deposit > 0) tags.push(`deposit-${Number.isInteger(deposit) ? deposit : deposit.toFixed(2)}`);
  const input = {
    lineItems: lines.map((l) => ({ variantId: l.variantId, quantity: qty(l.quantity) })),
    shippingAddress: address,
    billingAddress: address,
    tags,
    note: O.toLatinDigits(String(form.note || '').trim()) || undefined,
    shippingLine: { title: 'شحن', price: shipping },
  };
  const result = await client.createMessageOrder(input);
  sync.suppressNotify.add(result.orderId);
  // The deposit's day for the books (satr.deposit_at). The order already exists: if this fails the
  // books use the day they see the tag (usually today too), so it is not an error for the user.
  if (deposit > 0) {
    try { await client.setOrderMetafields(result.orderId, { deposit_at: cairoToday() }); } catch (e) { console.error('deposit_at:', e.message); }
  }
  const o = await sync.refresh(result.orderId);
  return { ...result, order: o };
});

// Language switch: reload the window (navigation from the page itself is blocked on purpose).
handle('app:reload', () => {
  setImmediate(() => { if (win && !win.isDestroyed()) win.webContents.reload(); });
  return true;
});

// ---------------- open at login ----------------
// Windows: launched with --hidden at login so it starts straight into the tray.
const LOGIN_ARGS = ['--hidden'];
const loginItemQuery = () => (IS_WIN ? { args: LOGIN_ARGS } : {});

handle('app:getLoginItem', () => ({
  supported: app.isPackaged && (IS_MAC || IS_WIN),
  openAtLogin: !!app.getLoginItemSettings(loginItemQuery()).openAtLogin,
}));
handle('app:setLoginItem', (enabled) => {
  if (!app.isPackaged) throw new Error(t('الخيار ده بيشتغل من النسخة المتسطّبة بس، مش من npm start'));
  app.setLoginItemSettings({ openAtLogin: !!enabled, ...(IS_WIN ? { args: LOGIN_ARGS } : {}) });
  settings.saveInternal({ loginItemAsked: true }); // the user's choice from now on
  return { supported: true, openAtLogin: !!app.getLoginItemSettings(loginItemQuery()).openAtLogin };
});

// ---------------- accounting (Supabase) ----------------
// Every Supabase call happens here in the main process; the window only gets results.
const acct = () => {
  if (!accounting) throw new Error(t('البرنامج لسه بيفتح، جرّب كمان ثانية'));
  return accounting;
};
handle('acct:status', () => acct().status());
handle('acct:saveConfig', async (cfg) => {
  const partial = {};
  if (cfg && typeof cfg.supabaseUrl === 'string') {
    const url = cfg.supabaseUrl.trim().replace(/\/+$/, '');
    if (url && !/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) throw new Error(t('رابط المشروع لازم يبقى بالشكل ده: https://xxxx.supabase.co'));
    partial.supabaseUrl = url;
  }
  if (cfg && cfg.supabaseAnonKey) partial.supabaseAnonKey = String(cfg.supabaseAnonKey).trim();
  settings.save(partial);
  await acct().ping({ force: true });
  return acct().status();
});
handle('acct:signIn', (email, password) => acct().signIn(email, password));
handle('acct:signOut', () => acct().signOut());
handle('acct:reconnect', async () => { await acct().tick(); return acct().status(); });
handle('acct:backupNow', async () => {
  const r = await acct().backupNow().catch((e) => { throw e.kind ? new Error(acctErrorMessage(e)) : e; });
  return { file: r && r.file, status: acct().status() };
});
const backupFolderHint = () => backupHint({ home: app.getPath('home'), current: acct().backupDir() });
handle('acct:backupHint', backupFolderHint);
/** Pick the folder, copy what's in the old one there (checked), then switch. The old folder stays as it was. */
handle('acct:chooseBackupDir', async () => {
  const from = acct().backupDir();
  const hint = await backupFolderHint();
  const best = hint.options.find((f) => !f.full);
  const r = await dialog.showOpenDialog(win, {
    title: t('اختار فولدر النسخ الاحتياطية'),
    ...(best && !hint.cloud ? { message: t('الأحسن تختار {name}: لو الجهاز اتعطل، النسخ تفضل موجودة', { name: best.name }) } : {}),
    defaultPath: best && !hint.cloud ? best.root : from,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return { status: acct().status(), moved: null };
  const to = folderFor(r.filePaths[0], hint.options);
  if (path.resolve(to) === path.resolve(from)) return { status: acct().status(), moved: null };
  let res;
  try {
    res = copyBackups(from, to);
  } catch (e) {
    throw new Error(t('مقدرتش أنسخ الملفات للفولدر الجديد، فالنسخ لسه في مكانها القديم: {error}', { error: e.message }));
  }
  settings.save({ backupDir: to });
  // The receipts' links follow their copies.
  for (const [key, f] of Object.entries(booksSvc().attachments())) if (res.receipts.has(f)) booksSvc().setAttachment(key, res.receipts.get(f));
  return { status: acct().status(), moved: { files: res.copied + res.same, conflicts: res.conflicts.length, from } };
});
handle('acct:openBackupDir', async () => {
  const dir = acct().backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const err = await shell.openPath(dir);
  if (err) throw new Error(err);
  return true;
});
handle('acct:pickRestore', async () => {
  const dir = acct().backupDir();
  const r = await dialog.showOpenDialog(win, {
    title: t('استرجاع من نسخة'),
    defaultPath: fs.existsSync(dir) ? dir : undefined,
    filters: [{ name: 'Satr backup', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  return acct().prepareRestore(r.filePaths[0]);
});
handle('acct:runRestore', (token) => acct().runRestore(token, (p) => send('acct:restoreProgress', p)));
handle('acct:retryFailed', (id) => acct().retryFailed(String(id)));
handle('acct:dismissFailed', (id) => acct().dismissFailed(String(id)));

// ---------------- the books («الحسابات») ----------------
// Rules: src/accounting/rules.js; service: src/main/books.js. The window calls a fixed list of methods.
const BOOKS_METHODS = new Set([
  'overview', 'info', 'listReviews', 'dismissReview', 'action', 'settle', 'setBooksStart', 'openingPrefill', 'postOpening',
  'closeMonth', 'reopenMonth', 'listSuppliers', 'createSupplier', 'listPartners', 'createPartner', 'setPartnerShare',
  'productList', 'saveCost', 'listRecurring', 'saveRecurring', 'stopRecurring', 'listAccounts', 'recentEntries',
  'entryLines', 'reverse', 'report', 'markManual',
]);
const booksSvc = () => {
  if (!books) throw new Error(t('البرنامج لسه بيفتح، جرّب كمان ثانية'));
  return books;
};
/** Database / connection errors in the interface language. */
const booksErr = (e) => { throw e && e.kind ? new Error(acctErrorMessage(e)) : e; };
handle('books:call', async (method, ...args) => {
  if (!BOOKS_METHODS.has(method)) throw new Error(t('إجراء مش معروف'));
  try {
    return await booksSvc()[method](...args);
  } catch (e) {
    return booksErr(e);
  }
});
handle('books:postNow', () => booksSvc().postOrders().catch(booksErr));
handle('books:saveWallets', (defaultWallet, gatewayWallets) => {
  settings.save({ acctDefaultWallet: defaultWallet, acctGatewayWallets: gatewayWallets });
  return { defaultWallet: settings.load().acctDefaultWallet, gatewayWallets: booksSvc().gatewayWallets() };
});
handle('books:importMeta', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: t('ملف مصروف إعلانات Meta'),
    properties: ['openFile'],
    filters: [{ name: 'Excel / CSV', extensions: ['xlsx', 'csv'] }],
  });
  if (canceled || !filePaths || !filePaths[0]) return null;
  const file = filePaths[0];
  const buf = fs.readFileSync(file);
  let table;
  if (/\.csv$/i.test(file)) table = L.parseCsv(buf.toString('utf8'));
  else if (/\.xlsx$/i.test(file)) table = await readFirstSheet(buf);
  else throw new Error(t('الملف لازم يكون xlsx أو csv'));
  const r = await booksSvc().importMeta(table, L.parseAmount).catch(booksErr);
  return { fileName: path.basename(file), ...r };
});
/** Expense receipt: copied next to the backups (attachments/<key>.<ext>); the books keep the link. */
handle('books:expense', async (p, withAttachment) => {
  const key = `app:${require('crypto').randomUUID()}`;
  let attachment = '';
  if (withAttachment) {
    const r = await dialog.showOpenDialog(win, { title: t('صورة الإيصال'), properties: ['openFile'], filters: [{ name: 'PDF / صور', extensions: ['pdf', 'png', 'jpg', 'jpeg', 'heic', 'webp'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const dir = path.join(acct().backupDir(), 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    attachment = path.join(dir, `${key.replace(/[^a-z0-9-]/gi, '_')}${path.extname(r.filePaths[0]).toLowerCase()}`);
    fs.copyFileSync(r.filePaths[0], attachment);
  }
  const res = await booksSvc().action('expense', { ...p, key }).catch(booksErr);
  if (attachment) booksSvc().setAttachment(key, attachment);
  return res;
});
handle('books:openAttachment', async (key) => {
  const f = booksSvc().attachmentOf(String(key));
  if (!f || !fs.existsSync(f)) throw new Error(t('الإيصال مش موجود على الجهاز ده'));
  const err = await shell.openPath(f);
  if (err) throw new Error(err);
  return true;
});
handle('books:exportReport', async (kind, from, to, opts = {}) => {
  const [ar, en] = await booksSvc().reportBoth(kind, from, to, opts).catch(booksErr);
  if (!ar.rows.length) throw new Error(t('مفيش بيانات في الفترة دي'));
  const span = [from || '…', to || '…'].join('_');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: I.isEn() ? en.title : ar.title,
    defaultPath: path.join(app.getPath('downloads'), `${en.title.replace(/[^A-Za-z0-9 ]/g, '').trim().replace(/\s+/g, '-')}-${span}.xlsx`),
    filters: [{ name: 'Excel', extensions: ['xlsx'] }],
  });
  if (canceled || !filePath) return null;
  const outPath = /\.xlsx$/i.test(filePath) ? filePath : filePath + '.xlsx';
  const sheet = (tbl, rtl) => ({
    name: tbl.title.slice(0, 31),
    headers: tbl.headers,
    rows: tbl.subtitle ? [[tbl.subtitle], ...tbl.rows] : tbl.rows,
    rtl,
  });
  try {
    fs.writeFileSync(outPath, await writeWorkbook([sheet(ar, true), { ...sheet(en, false), name: `${en.title.slice(0, 27)} EN` }]));
  } catch (e) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw new Error(t('مش قادر أحفظ الملف — غالباً مفتوح في Excel. اقفله أو اختار اسم تاني وجرّب تاني.'));
    throw e;
  }
  shell.showItemInFolder(outPath);
  return { file: outPath, count: ar.rows.length };
});

/** After a sync: post the orders' entries (debounced, quiet on failure — the list shows why). */
let booksTimer = null;
function scheduleBooks(delay = 20000) {
  if (!books) return;
  clearTimeout(booksTimer);
  booksTimer = setTimeout(() => {
    books.postOrders().then(() => send('books:changed', null)).catch((e) => console.error('books:', e.message));
  }, delay);
}

// ---------------- app lifecycle ----------------
function startedHidden() {
  if (process.argv.includes('--hidden')) return true;
  try {
    return IS_MAC && !!app.getLoginItemSettings().wasOpenedAtLogin; // macOS < 13 only; harmless elsewhere
  } catch {
    return false;
  }
}

app.on('second-instance', showWindow);
app.on('before-quit', () => { quitting = true; }); // Cmd+Q, Dock → Quit, AppleScript quit, installer
app.on('activate', () => { if (win) showWindow(); }); // macOS: Dock icon clicked

app.whenReady().then(() => {
  const hidden = startedHidden();
  if (hidden && IS_MAC && app.dock) app.dock.hide();
  I.setLang(settings.load().language);
  applyTheme();
  nativeTheme.on('updated', () => { if (win && !win.isDestroyed()) win.setBackgroundColor(windowBackground()); });
  createWindow({ show: !hidden });
  if (IS_WIN) {
    // Windows logs off / shuts down: let the window really close.
    win.on('session-end', () => { quitting = true; });
  }
  createTray();
  try { ensureLoginDefault({ app, settings, isMac: IS_MAC }); } catch (e) { console.error('login item:', e.message); }
  startSync();
  accounting = new Accounting({ settings, dirs: { userData: app.getPath('userData'), documents: app.getPath('documents') } });
  accounting.on('status', (st) => send('acct:status', st));
  accounting.start();
  books = new Books({ accounting, getOrders: () => (sync ? sync.list() : []), userData: app.getPath('userData'), getShopify: () => client, refreshOrder: (id) => sync.refresh(id) });
  // Hourly (and shortly after start): every synced order, recurring expenses that fell due, and once a
  // day the read-only check of the books against Shopify (docs/KNOWN-ISSUES.md).
  const booksTick = () => books.postOrders().then(() => books.postRecurringDue()).then(() => books.auditIfDue()).then(() => send('books:changed', null)).catch((e) => console.error('books:', e.message));
  setTimeout(booksTick, 60000);
  setInterval(booksTick, 3600 * 1000);
});

// The window is hidden, never destroyed, on close — so this only fires on a real quit.
app.on('window-all-closed', () => {
  if (quitting) app.quit();
});
