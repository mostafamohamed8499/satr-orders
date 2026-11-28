/*
 * Order sync. Shopify is the source of truth; this is only an in-memory mirror plus a small
 * cache file so the list shows instantly on launch. Every device polls every 15 s for
 * orders with updated_at > last sync. First run pulls the last 30 days.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const POLL_MS = 15000;
const OVERLAP_MS = 60 * 1000; // re-read the last minute to tolerate clock skew / late indexing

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
    this.loadCache();
  }

  loadCache() {
    try {
      const c = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (c.domain !== this.getDomain()) return;
      this.lastSync = c.lastSync;
      for (const o of c.orders || []) this.orders.set(o.id, o);
    } catch {
      /* no cache yet */
    }
  }

  saveCache() {
    try {
      fs.writeFileSync(
        this.cacheFile,
        JSON.stringify({ domain: this.getDomain(), lastSync: this.lastSync, orders: [...this.orders.values()] })
      );
    } catch (e) {
      this.emit('error', e);
    }
  }

  reset() {
    this.stop();
    this.orders.clear();
    this.lastSync = null;
    try { fs.unlinkSync(this.cacheFile); } catch { /* ignore */ }
  }

  list() {
    return [...this.orders.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  /** Put fresh copies from Shopify into the mirror and tell the UI. */
  upsert(orders, { notify = false } = {}) {
    const fresh = [];
    for (const o of orders) {
      const isNew = !this.orders.has(o.id);
      this.orders.set(o.id, o);
      if (isNew && notify && !this.suppressNotify.has(o.id)) fresh.push(o);
      if (!this.lastSync || o.updatedAt > this.lastSync) this.lastSync = o.updatedAt;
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
      if (firstRun && !orders.length) this.lastSync = new Date().toISOString();
      this.upsert(changed, { notify: !firstRun && !!prev });
      this.emit('status', { ok: true, at: new Date().toISOString(), count: this.orders.size });
    } catch (e) {
      this.emit('status', { ok: false, at: new Date().toISOString(), error: e.message });
    } finally {
      this.running = false;
    }
  }

  start() {
    this.stop();
    this.pollOnce();
    this.timer = setInterval(() => this.pollOnce(), POLL_MS);
  }

  stop() {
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
