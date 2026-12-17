/* Settings persisted in userData/settings.json; secrets encrypted with Electron safeStorage. */
'use strict';
const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');

// The Supabase anon/publishable key is public by design (see src/shared/supabase-project.js), so it
// is not one of these; a value saved encrypted by 1.8.0 is still read (see load()).
const SECRET_KEYS = ['clientSecret', 'adminToken', 'supabaseSession'];
// Set by the app itself, never from the Settings form (and never sent to the window).
const INTERNAL_KEYS = ['supabaseSession', 'acctOrgId', 'acctShopName', 'acctLastBackup', 'acctLastPing', 'loginItemAsked'];
const THEMES = ['system', 'light', 'dark'];
const LANGUAGES = ['ar', 'en'];
const BLACK_HORSE_RATES = require('../shared/blackhorse-rates');
const { toLatinDigits } = require('../shared/orders');
const { t } = require('../shared/i18n');
const SATR_SUPABASE = require('../shared/supabase-project');

const DEFAULTS = {
  storeDomain: '0bhtzh-gk.myshopify.com',
  apiVersion: '2026-10',
  authMode: 'client', // 'client' = client credentials grant, 'token' = shpat_ token
  clientId: '',
  clientSecret: '',
  adminToken: '',
  depositPerPiece: 200,
  senderName: 'ستر',
  whatsappNumber: '01128694391', // store number printed on the label as the sender
  paymentNumber: '01011628139', // Vodafone Cash / InstaPay number in the WhatsApp message
  bhNotes: 'المعاينة قبل الدفع - استبدال فقط - الاتصال قبل الوصول',
  defaultShipping: 70,
  sound: true,
  courierName: 'بلاك هورس', // shown in the settlement tab
  returnsChaseDays: 7, // returns on the way back longer than this are shown in red
  theme: 'system', // 'system' | 'light' | 'dark'
  language: 'ar', // interface language: 'ar' | 'en'
  brandColor: '#6e4b3b', // accent color of the app (buttons, highlights)
  // Black Horse shipping price per governorate (key = governorate as written in AreasView).
  // Editable in Settings; a governorate with no price falls back to defaultShipping.
  shippingRates: { ...BLACK_HORSE_RATES },
  loginItemAsked: false, // true once opening at login was set (by default, or by the checkbox)
  shippingRatesEdited: false, // true once prices were changed in Settings on this device
  // Accounting on Supabase. Only the project URL + publishable key: RLS does the rest.
  // Satr's own project is the default, so only email and password are typed in.
  supabaseUrl: SATR_SUPABASE.url,
  supabaseAnonKey: SATR_SUPABASE.anonKey,
  backupDir: '', // empty = Documents/Satr Backups
  supabaseSession: '', // JSON of the signed-in session, encrypted like the other secrets
  acctOrgId: '',
  acctShopName: '',
  acctLastBackup: '', // YYYY-MM-DD of the last daily backup
  acctLastPing: 0, // ms timestamp of the last keep-awake ping
  acctDefaultWallet: 'vodafone_cash', // where a deposit arrives unless the drawer says otherwise
  acctGatewayWallets: {}, // Shopify payment method (lower case) → wallet, on top of the built-in ones
};

const WALLET_KEYS = ['cash', 'vodafone_cash', 'bank'];

/** Keep only governorate → non-negative number; blank removes the price. */
function cleanRates(v) {
  const out = {};
  if (!v || typeof v !== 'object') return out;
  for (const [gov, price] of Object.entries(v)) {
    const key = String(gov).trim();
    if (!key || key.length > 120) continue;
    if (price === '' || price == null) continue;
    const n = Number(toLatinDigits(price));
    if (Number.isFinite(n) && n >= 0) out[key] = Math.round(n * 100) / 100;
  }
  return out;
}

const file = () => path.join(app.getPath('userData'), 'settings.json');
let cache = null;

function encrypt(value) {
  if (!value) return '';
  if (!safeStorage.isEncryptionAvailable()) throw new Error(t('التشفير (safeStorage) مش متاح على الجهاز ده'));
  return 'enc:' + safeStorage.encryptString(value).toString('base64');
}

function decrypt(value) {
  if (!value) return '';
  if (!String(value).startsWith('enc:')) return '';
  try {
    return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'));
  } catch {
    return '';
  }
}

function load() {
  if (cache) return cache;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    raw = {};
  }
  const s = { ...DEFAULTS, ...raw };
  // Until prices are edited in Settings on this device, use the built-in Black Horse price list.
  s.shippingRates = raw.shippingRatesEdited ? cleanRates(raw.shippingRates) : { ...DEFAULTS.shippingRates };
  s.shippingRatesEdited = !!raw.shippingRatesEdited;
  for (const k of SECRET_KEYS) s[k] = decrypt(raw[k]);
  // 1.8.0 kept the anon key encrypted; it's plain now. Empty means the built-in project.
  if (String(raw.supabaseAnonKey || '').startsWith('enc:')) s.supabaseAnonKey = decrypt(raw.supabaseAnonKey);
  s.supabaseUrl = s.supabaseUrl || DEFAULTS.supabaseUrl;
  s.supabaseAnonKey = s.supabaseAnonKey || DEFAULTS.supabaseAnonKey;
  cache = s;
  return s;
}

function save(partial, { internal = false } = {}) {
  const current = load();
  const next = { ...current };
  for (const [k, v] of Object.entries(partial || {})) {
    if (!(k in DEFAULTS)) continue;
    if (INTERNAL_KEYS.includes(k) !== internal) continue;
    // Empty secret field from the UI means "keep the saved one" (the app itself may clear one).
    if (SECRET_KEYS.includes(k) && (v === '' || v == null)) {
      if (internal) next[k] = '';
      continue;
    }
    if (k === 'supabaseUrl') { next[k] = String(v || '').trim().replace(/\/+$/, '') || DEFAULTS.supabaseUrl; continue; }
    // Empty key field from the UI means "keep the saved one", like a secret.
    if (k === 'supabaseAnonKey') { if (String(v || '').trim()) next[k] = String(v).trim(); continue; }
    if (k === 'shippingRates') { next[k] = cleanRates(v); next.shippingRatesEdited = true; continue; }
    if (k === 'shippingRatesEdited') continue;
    if (k === 'theme') { if (THEMES.includes(v)) next.theme = v; continue; }
    if (k === 'language') { if (LANGUAGES.includes(v)) next.language = v; continue; }
    if (k === 'acctDefaultWallet') { if (WALLET_KEYS.includes(v)) next[k] = v; continue; }
    if (k === 'acctGatewayWallets') {
      const m = {};
      for (const [g, w] of Object.entries(v && typeof v === 'object' ? v : {})) {
        const name = String(g).trim().toLowerCase();
        if (name && WALLET_KEYS.includes(w)) m[name] = w;
      }
      next[k] = m;
      continue;
    }
    if (k === 'backupDir') { next[k] = String(v || ''); continue; } // a path: kept exactly as picked
    if (k === 'brandColor') { if (/^#[0-9a-f]{6}$/i.test(String(v))) next.brandColor = String(v).toLowerCase(); continue; }
    next[k] = typeof DEFAULTS[k] === 'number' ? Number(toLatinDigits(v)) || 0 : typeof DEFAULTS[k] === 'boolean' ? !!v : toLatinDigits(String(v).trim());
  }
  const onDisk = { ...next };
  for (const k of SECRET_KEYS) onDisk[k] = encrypt(next[k]);
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(onDisk, null, 2), { mode: 0o600 });
  cache = next;
  return next;
}

/** What the renderer may see: secrets are never sent, only whether they are set. */
function publicView() {
  const s = load();
  const out = { ...s };
  for (const k of SECRET_KEYS) {
    out[k] = '';
    out[k + 'Set'] = !!s[k];
  }
  delete out.supabaseSession;
  delete out.supabaseSessionSet;
  return out;
}

const isConfigured = () => {
  const s = load();
  return !!s.storeDomain && (s.authMode === 'token' ? !!s.adminToken : !!(s.clientId && s.clientSecret));
};

/** For the app's own state (session, shop id, last backup): may clear secrets. */
const saveInternal = (partial) => save(partial, { internal: true });

module.exports = { load, save, saveInternal, publicView, isConfigured, DEFAULTS, THEMES, INTERNAL_KEYS };
