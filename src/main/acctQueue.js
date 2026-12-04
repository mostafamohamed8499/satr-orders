/* Offline queue for accounting writes. Whatever is typed while the internet (or the Supabase
 * project) is down is saved to disk first and sent in order when the connection is back, so
 * nothing is lost. Posts carry an idempotency key, so sending one twice never doubles it.
 * A write the database refuses (e.g. a closed month) moves to `failed` with the reason, to be
 * reviewed; it is never dropped silently. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Errors that mean "try again later" rather than "this write is wrong".
const RETRY_KINDS = new Set(['offline', 'paused', 'auth', 'config']);
const isTransient = (e) => !e || !e.kind || RETRY_KINDS.has(e.kind) || (e.kind === 'http' && !(e.status >= 400 && e.status < 500));

class AcctQueue {
  constructor(file) {
    this.file = file;
    this.items = [];
    this.failed = [];
    this.flushing = null;
    this.load();
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.items = Array.isArray(d.items) ? d.items : [];
      this.failed = Array.isArray(d.failed) ? d.failed : [];
    } catch {
      this.items = [];
      this.failed = [];
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ items: this.items, failed: this.failed }, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** op: 'post' | 'reverse' | …; args are what the runner needs. Saved before returning. */
  add(op, args, label = '') {
    const item = { id: crypto.randomUUID(), op, args, label, createdAt: new Date().toISOString(), attempts: 0, lastError: null };
    this.items.push(item);
    this.save();
    return item;
  }

  get size() { return this.items.length; }

  /**
   * Send queued items in order with run(item) → result. Stops at the first item that can't be
   * sent now (offline / paused / signed out) and keeps it and everything after it.
   * Returns { sent: [{ item, result }], stoppedBy: error|null }.
   */
  flush(run) {
    // One flush at a time. A flush asked for while one runs waits for it and then runs again,
    // so an item added meanwhile (after the running loop may have finished) is sent now.
    if (this.flushing) {
      return this.flushing.then((a) => this.flush(run).then((b) => ({ sent: [...a.sent, ...b.sent], stoppedBy: b.stoppedBy })));
    }
    // Clear the marker only after it is set: with nothing queued the loop finishes at once.
    const p = this.sendAll(run).finally(() => { if (this.flushing === p) this.flushing = null; });
    this.flushing = p;
    return p;
  }

  async sendAll(run) {
    const sent = [];
    let stoppedBy = null;
    while (this.items.length) {
      const item = this.items[0];
      item.attempts += 1;
      try {
        const result = await run(item);
        this.items.shift();
        sent.push({ item, result });
      } catch (e) {
        if (isTransient(e)) {
          item.lastError = e.message;
          stoppedBy = e;
          break;
        }
        this.items.shift();
        this.failed.push({ ...item, lastError: e.message, code: e.code || null, failedAt: new Date().toISOString() });
      } finally {
        this.save();
      }
    }
    return { sent, stoppedBy };
  }

  /** Put a failed item back in the queue (after fixing the cause, e.g. reopening a month). */
  retryFailed(id) {
    const i = this.failed.findIndex((f) => f.id === id);
    if (i < 0) return false;
    const [f] = this.failed.splice(i, 1);
    this.items.push({ id: f.id, op: f.op, args: f.args, label: f.label, createdAt: f.createdAt, attempts: 0, lastError: null });
    this.save();
    return true;
  }

  dismissFailed(id) {
    const before = this.failed.length;
    this.failed = this.failed.filter((f) => f.id !== id);
    this.save();
    return this.failed.length < before;
  }
}

module.exports = { AcctQueue, RETRY_KINDS, isTransient };
