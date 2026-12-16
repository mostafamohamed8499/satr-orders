/*
 * The «اتشحن» step: adds the `shipped` tag to orders already exported to Black Horse.
 * Used by the question after an export and by the bulk button in the Orders view.
 */
'use strict';
const O = require('../shared/orders');
const { t } = require('../shared/i18n');

/**
 * Shopify-first, like every other write: re-read the orders, skip the ones that may not move
 * (O.shipBlockReason), add the tag one by one, then refresh the mirror from Shopify.
 * Returns { done: [names], doneIds, skipped: [{ name, reason }] }.
 */
async function markShipped(client, sync, ids) {
  const fresh = await client.ordersByIds([...new Set(ids)]);
  sync.upsert(fresh);
  const byId = new Map(fresh.map((o) => [o.id, o]));
  const done = [];
  const skipped = [];
  for (const id of new Set(ids)) {
    const o = byId.get(id);
    if (!o) { skipped.push({ name: id.split('/').pop(), reason: t('مش موجود') }); continue; }
    const why = O.shipBlockReason(o);
    if (why) { skipped.push({ name: o.name, reason: t(why) }); continue; }
    try {
      await client.addTags(id, ['shipped']);
      done.push(o);
    } catch (e) {
      skipped.push({ name: o.name, reason: e.message });
    }
  }
  if (done.length) {
    try {
      sync.upsert(await client.ordersByIds(done.map((o) => o.id)));
    } catch {
      // The tags are on Shopify already: the next sync brings them.
    }
  }
  return { done: done.map((o) => o.name), doneIds: done.map((o) => o.id), skipped };
}

module.exports = { markShipped };
