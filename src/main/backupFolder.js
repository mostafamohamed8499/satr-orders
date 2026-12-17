/*
 * The folder for the accounting backups and the receipts (attachments/): which cloud folder on this
 * computer to recommend, and copying what's there when another folder is picked.
 * Nothing already there is ever deleted or overwritten: the old folder stays as it was.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const SUBFOLDER = 'Satr Backups';
const BACKUP_FILE = /^satr-backup-\d{4}-\d{2}-\d{2}\.json$/;
const LOW_SPACE = 100 * 1024 * 1024; // less than this left in iCloud counts as full

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const list = (p) => { try { return fs.readdirSync(p); } catch { return []; } };
/** Like list, but only a missing folder counts as empty: any other failure must stop the copy. */
const listOrFail = (p) => {
  try { return fs.readdirSync(p); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
};
const inside = (child, parent) => {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};

/** Cloud folders that exist on this computer: [{ name, root }]. */
function cloudFolders(home, platform = process.platform) {
  const out = [];
  const add = (name, root) => { if (isDir(root)) out.push({ name, root }); };
  if (platform === 'darwin') {
    add('iCloud Drive', path.join(home, 'Library/Mobile Documents/com~apple~CloudDocs'));
    const cs = path.join(home, 'Library/CloudStorage');
    for (const d of list(cs).filter((x) => /^GoogleDrive-/.test(x))) {
      // «My Drive» is named in the Google account's language.
      const inner = list(path.join(cs, d)).filter((x) => !x.startsWith('.') && !/^shared/i.test(x));
      const mine = inner.includes('My Drive') ? 'My Drive' : inner[0];
      if (mine) add('Google Drive', path.join(cs, d, mine));
    }
  } else if (platform === 'win32') {
    add('iCloud Drive', path.join(home, 'iCloudDrive'));
    add('Google Drive', 'G:\\My Drive');
  }
  add('Google Drive', path.join(home, 'Google Drive', 'My Drive'));
  return out;
}

/** Bytes left in iCloud as macOS reports them, or null when it can't be told. */
function icloudBytesLeft(run = execFile) {
  return new Promise((resolve) => {
    run('/usr/bin/brctl', ['quota'], { timeout: 5000 }, (err, stdout) => {
      const m = err ? null : /(\d+) bytes of quota remaining/.exec(String(stdout));
      resolve(m ? Number(m[1]) : null);
    });
  });
}

/**
 * What to tell the user about the folder: { current, cloud, options } where cloud is the cloud folder
 * the backups are in now (or null) and options the ones to recommend, the ones with space first.
 * Each is { name, root, full }.
 */
async function backupHint({ home, current, platform = process.platform, bytesLeft = icloudBytesLeft }) {
  const found = cloudFolders(home, platform);
  const left = platform === 'darwin' && found.some((f) => f.name === 'iCloud Drive') ? await bytesLeft() : null;
  const options = found
    .map((f) => ({ ...f, full: f.name === 'iCloud Drive' && left != null && left < LOW_SPACE }))
    .sort((a, b) => Number(a.full) - Number(b.full));
  return { current, cloud: options.find((f) => inside(current, f.root)) || null, options };
}

/** The top of a cloud drive was picked → keep the files together in their own folder there. */
function folderFor(picked, options) {
  return options.some((f) => path.resolve(f.root) === path.resolve(picked)) ? path.join(picked, SUBFOLDER) : picked;
}

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/**
 * Copy the backups and the receipts from one folder to another, checking every copy.
 * A file already there is never replaced: it counts as `same`, or goes to `conflicts` when its content
 * differs. Throws when a file can't be copied (the caller then keeps the old folder).
 * Returns { copied, same, conflicts: [names], receipts: Map(old path → new path) }.
 */
function copyBackups(from, to) {
  const res = { copied: 0, same: 0, conflicts: [], receipts: new Map() };
  fs.mkdirSync(to, { recursive: true });
  fs.accessSync(to, fs.constants.W_OK);
  if (fs.realpathSync(to) === (isDir(from) ? fs.realpathSync(from) : '')) return res;
  const jobs = listOrFail(from).filter((f) => BACKUP_FILE.test(f)).map((f) => [f, false]);
  for (const f of listOrFail(path.join(from, 'attachments'))) if (!f.startsWith('.')) jobs.push([path.join('attachments', f), true]);
  for (const [rel, receipt] of jobs) {
    const src = path.join(from, rel);
    const dst = path.join(to, rel);
    if (!fs.statSync(src).isFile()) continue;
    const want = sha(src);
    if (fs.existsSync(dst)) {
      if (sha(dst) !== want) { res.conflicts.push(rel); continue; }
      res.same++;
    } else {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const tmp = `${dst}.${process.pid}.tmp`;
      try {
        fs.copyFileSync(src, tmp);
        if (sha(tmp) !== want) throw new Error(`copy check failed: ${rel}`);
        fs.renameSync(tmp, dst);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* our own half copy, if any */ }
        throw e;
      }
      res.copied++;
    }
    if (receipt) res.receipts.set(src, dst);
  }
  return res;
}

module.exports = { cloudFolders, icloudBytesLeft, backupHint, folderFor, copyBackups, SUBFOLDER };
