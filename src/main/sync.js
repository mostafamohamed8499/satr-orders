/*
 * Order sync. Shopify is the source of truth; this is only an in-memory mirror plus a small
 * cache file so the list shows instantly on launch. Every device polls every 15 s for
 * orders with updated_at > last sync. First run pulls the last 30 days, then the older orders are
 * brought in once, quietly (backfill).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const POLL_MS = 15000;
// Re-read the last few minutes every poll: Shopify's search index can lag behind a new order,
// and orders we already have are skipped unless they changed, so the overlap costs little.
const OVERLAP_MS = 5 * 60 * 1000;
const BACKFILL_RETRY_MS = 10 * 60 * 1000; // after a failed automatic backfill
const BACKFILL_MAX_PAGES = 1000; // 50,000 orders
const NEW_ORDER_WINDOW_MS = 24 * 3600 * 1000; // only orders created in the last day count as "new"

class OrderSync extends EventEmitter {
  constructor(client, cacheDir, getDomain) {
    super();
    this.client = client;
    this.cacheFile = path.join(cacheDir, 'orders-cache.json');
    this.getDomain = getDomain;
    this.orders = new Map();
    this.lastSync = null;
    this.timer = null;
    this.running = false;
    this.suppressNotify = new Set(); // orders created from this device
    this.backfilled = false; // the orders from before the first run are in the mirror (kept in the cache file)
    this.filling = null;
    this.backfillRetryAt = 0;
    this.gen = 0; // goes up on stop(): a backfill still on its way then is dropped
    this.loadCache();
  }

  loadCache() {
    try {
      const c = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (c.domain !== this.getDomain()) return;
      this.lastSync = c.lastSync;
      this.backfilled = c.backfilled === true;
      for (const o of c.orders || []) this.orders.set(o.id, o);
    } catch {
      /* no cache yet */
    }
  }

  saveCache() {
    try {
      fs.writeFileSync(
        this.cacheFile,
        JSON.stringify({ domain: this.getDomain(), lastSync: this.lastSync, backfilled: this.backfilled, orders: [...this.orders.values()] })
      );
    } catch (e) {
      // never emit 'error' here: with no listener it would crash the app
      console.error('orders cache not saved:', e.message);
    }
  }

  reset() {
    this.stop();
    this.orders.clear();
    this.lastSync = null;
    this.backfilled = false;
    try { fs.unlinkSync(this.cacheFile); } catch { /* ignore */ }
  }

  list() {
    return [...this.orders.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  /**
   * Put fresh copies from Shopify into the mirror and tell the UI.
   * lastSync is NOT moved here: only a poll may move it (see pollOnce), otherwise an order we
   * just edited would push it past a new order Shopify hasn't indexed yet, and that order would
   * never be fetched.
   */
  upsert(orders, { notify = false } = {}) {
    const fresh = [];
    const recent = Date.now() - NEW_ORDER_WINDOW_MS;
    for (const o of orders) {
      const isNew = !this.orders.has(o.id);
      this.orders.set(o.id, o);
      const createdRecently = new Date(o.createdAt).getTime() >= recent;
      if (isNew && notify && createdRecently && !this.suppressNotify.has(o.id)) fresh.push(o);
    }
    if (orders.length) {
      this.saveCache();
      this.emit('updated', orders);
    }
    if (fresh.length) this.emit('new-orders', fresh);
  }

  async pollOnce() {
    if (this.running) return;
    this.running = true;
    try {
      const firstRun = !this.lastSync;
      let q;
      if (firstRun) {
        const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
        q = `created_at:>='${since}'`;
      } else {
        const since = new Date(new Date(this.lastSync).getTime() - OVERLAP_MS).toISOString();
        q = `updated_at:>'${since}'`;
      }
      const orders = await this.client.ordersByQuery(q);
      // Only notify for orders created after the previous sync (not for the initial 30-day pull).
      const prev = this.lastSync;
      const changed = orders.filter((o) => {
        const old = this.orders.get(o.id);
        return !old || old.updatedAt !== o.updatedAt;
      });
      this.upsert(changed, { notify: !firstRun && !!prev });
      // advance only from what this query returned (Shopify's clock, not ours)
      for (const o of orders) if (!this.lastSync || o.updatedAt > this.lastSync) this.lastSync = o.updatedAt;
      if (firstRun && !orders.length) this.lastSync = new Date().toISOString();
      if (this.lastSync !== prev) this.saveCache();
      this.emit('status', { ok: true, at: new Date().toISOString(), count: this.orders.size });
    } catch (e) {
      this.emit('status', { ok: false, at: new Date().toISOString(), error: e.message });
    } finally {
      this.running = false;
    }
  }

  /**
   * Bring in every order that isn't in the mirror yet (older than the first run's 30 days), without
   * notifications and without moving lastSync. Orders already here are left alone: the polls keep them
   * fresh, and a copy read minutes ago must not replace a newer one. Orders of the last day are left to
   * the polls, which notify about them. Returns { added, total }, plus dropped: true if the sync was
   * stopped meanwhile (nothing was added).
   */
  backfill() {
    if (!this.filling) this.filling = this.runBackfill().finally(() => { this.filling = null; });
    return this.filling;
  }

  async runBackfill() {
    const gen = this.gen;
    const all = await this.client.ordersByQuery(`created_at:<='${new Date(Date.now() - NEW_ORDER_WINDOW_MS).toISOString()}'`, { maxPages: BACKFILL_MAX_PAGES });
    if (gen !== this.gen) return { added: 0, total: this.orders.size, dropped: true };
    const missing = all.filter((o) => !this.orders.has(o.id));
    this.backfilled = true;
    if (missing.length) this.upsert(missing);
    else this.saveCache();
    this.emit('status', { ok: true, at: new Date().toISOString(), count: this.orders.size });
    return { added: missing.length, total: this.orders.size };
  }

  /** One timer step: poll, then (once per store) the automatic backfill. */
  async tick() {
    const gen = this.gen;
    await this.pollOnce();
    if (gen !== this.gen) return; // stopped or restarted while polling
    if (this.backfilled || this.filling || !this.lastSync || Date.now() < this.backfillRetryAt) return;
    try {
      await this.backfill();
    } catch (e) {
      this.backfillRetryAt = Date.now() + BACKFILL_RETRY_MS;
      console.error('older orders not fetched:', e.message);
    }
  }

  start() {
    this.stop();
    this.tick();
    this.timer = setInterval(() => this.tick(), POLL_MS);
  }

  stop() {
    this.gen++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Re-read one order from Shopify (after a write) and update the mirror. */
  async refresh(id) {
    const o = await this.client.order(id);
    this.upsert([o]);
    return o;
  }
}

module.exports = { OrderSync, POLL_MS };
