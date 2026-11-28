/* Settings persisted in userData/settings.json; secrets encrypted with Electron safeStorage. */
'use strict';
const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');

const SECRET_KEYS = ['clientSecret', 'adminToken'];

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
};

const file = () => path.join(app.getPath('userData'), 'settings.json');
let cache = null;

function encrypt(value) {
  if (!value) return '';
  if (!safeStorage.isEncryptionAvailable()) throw new Error('التشفير (safeStorage) مش متاح على الجهاز ده');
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
  for (const k of SECRET_KEYS) s[k] = decrypt(raw[k]);
  cache = s;
  return s;
}

function save(partial) {
  const current = load();
  const next = { ...current };
  for (const [k, v] of Object.entries(partial || {})) {
    if (!(k in DEFAULTS)) continue;
    // Empty secret field from the UI means "keep the saved one".
    if (SECRET_KEYS.includes(k) && (v === '' || v == null)) continue;
    next[k] = typeof DEFAULTS[k] === 'number' ? Number(v) || 0 : typeof DEFAULTS[k] === 'boolean' ? !!v : String(v).trim();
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
  return out;
}

const isConfigured = () => {
  const s = load();
  return !!s.storeDomain && (s.authMode === 'token' ? !!s.adminToken : !!(s.clientId && s.clientSecret));
};

module.exports = { load, save, publicView, isConfigured, DEFAULTS };
