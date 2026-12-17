/* Shopify Admin GraphQL client: client-credentials token (auto refresh) or shpat_ token fallback. */
'use strict';
const crypto = require('crypto');
const { t } = require('../shared/i18n');
const { METAFIELD_TYPES } = require('../shared/lifecycle');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Today in Cairo, YYYY-MM-DD (satr.deposit_at). */
const cairoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const ORDER_FIELDS = `
  id legacyResourceId name createdAt updatedAt cancelledAt
  displayFinancialStatus displayFulfillmentStatus
  tags note phone email sourceName
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  totalOutstandingSet { shopMoney { amount } }
  totalShippingPriceSet { shopMoney { amount } }
  shippingAddress { name firstName lastName phone address1 address2 city province provinceCode countryCodeV2 }
  billingAddress { name phone address1 address2 city province provinceCode }
  lineItems(first: 50) { nodes { title variantTitle quantity currentQuantity sku originalUnitPriceSet { shopMoney { amount } } } }
  bhArea: metafield(namespace: "satr", key: "bh_area") { value }
  deliveredAt: metafield(namespace: "satr", key: "delivered_at") { value }
  returnReason: metafield(namespace: "satr", key: "return_reason") { value }
  returnedAt: metafield(namespace: "satr", key: "returned_at") { value }
  returnReceivedAt: metafield(namespace: "satr", key: "return_received_at") { value }
  settledAt: metafield(namespace: "satr", key: "settled_at") { value }
  settlementRef: metafield(namespace: "satr", key: "settlement_ref") { value }
  restocked: metafield(namespace: "satr", key: "restocked") { value }
  paymentTerms { paymentTermsType paymentTermsName }
  paymentGatewayNames
  transactions(first: 20) { kind status processedAt gateway }
  depositWallet: metafield(namespace: "satr", key: "deposit_wallet") { value }
  manualPosting: metafield(namespace: "satr", key: "manual_posting") { value }
  depositAt: metafield(namespace: "satr", key: "deposit_at") { value }
`;

/** When the order was paid online: the last successful sale / capture. */
function paidAtOf(n) {
  const ok = (n.transactions || []).filter((x) => x && x.status === 'SUCCESS' && (x.kind === 'SALE' || x.kind === 'CAPTURE') && x.processedAt);
  return ok.map((x) => x.processedAt).sort().pop() || '';
}

/** Shopify order → the flat object the app uses everywhere. */
function normalizeOrder(n) {
  const sa = n.shippingAddress || n.billingAddress || {};
  const items = (n.lineItems?.nodes || [])
    .map((li) => ({
      title: li.title,
      variantTitle: li.variantTitle && li.variantTitle !== 'Default Title' ? li.variantTitle : '',
      quantity: li.currentQuantity ?? li.quantity,
      sku: li.sku || '',
      price: parseFloat(li.originalUnitPriceSet?.shopMoney?.amount || 0),
    }))
    .filter((i) => i.quantity > 0);
  return {
    id: n.id,
    legacyId: n.legacyResourceId,
    name: n.name,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    cancelledAt: n.cancelledAt,
    financialStatus: n.displayFinancialStatus,
    fulfillmentStatus: n.displayFulfillmentStatus,
    tags: n.tags || [],
    note: n.note || '',
    sourceName: n.sourceName || '',
    email: n.email || '',
    total: parseFloat(n.currentTotalPriceSet?.shopMoney?.amount || 0),
    currency: n.currentTotalPriceSet?.shopMoney?.currencyCode || 'EGP',
    // What Shopify still has unpaid (partly paid or refunded online orders); null on old cached orders.
    outstanding: n.totalOutstandingSet?.shopMoney?.amount != null ? parseFloat(n.totalOutstandingSet.shopMoney.amount) : null,
    shipping: parseFloat(n.totalShippingPriceSet?.shopMoney?.amount || 0),
    customerName: sa.name || [sa.firstName, sa.lastName].filter(Boolean).join(' '),
    phone: sa.phone || n.phone || n.billingAddress?.phone || '',
    address1: sa.address1 || '',
    address2: sa.address2 || '',
    city: sa.city || '',
    province: sa.province || '',
    provinceCode: sa.provinceCode || '',
    items,
    bhArea: n.bhArea?.value || '',
    deliveredAt: n.deliveredAt?.value || '',
    returnReason: n.returnReason?.value || '',
    returnedAt: n.returnedAt?.value || '',
    returnReceivedAt: n.returnReceivedAt?.value || '',
    settledAt: n.settledAt?.value || '',
    settlementRef: n.settlementRef?.value || '',
    restocked: n.restocked?.value === 'true',
    paymentTerms: n.paymentTerms?.paymentTermsType || '',
    gateways: n.paymentGatewayNames || [],
    paidAt: paidAtOf(n),
    depositWallet: n.depositWallet?.value || '',
    // «اعكس وهسجّله بإيدي»: the books post nothing automatic for this order (ACCOUNTING_RULES §4).
    manualPosting: n.manualPosting?.value === 'true',
    // The day the deposit was marked / corrected in Satr (ACCOUNTING_RULES §2): the deposit entry's date.
    depositAt: n.depositAt?.value || '',
  };
}

class ShopifyClient {
  /** getSettings() must return { storeDomain, apiVersion, authMode, clientId, clientSecret, adminToken } */
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.token = null;
    this.tokenExpiresAt = 0;
  }

  resetToken() {
    this.token = null;
    this.tokenExpiresAt = 0;
  }

  domain() {
    let d = String(this.getSettings().storeDomain || '').trim().toLowerCase();
    d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (d && !d.includes('.')) d += '.myshopify.com';
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(d)) throw new Error(t('دومين المتجر لازم يكون xxxx.myshopify.com'));
    return d;
  }

  async accessToken() {
    const s = this.getSettings();
    if (s.authMode === 'token') {
      if (!s.adminToken) throw new Error(t('مفيش Admin API token في الإعدادات'));
      return s.adminToken;
    }
    if (this.token && Date.now() < this.tokenExpiresAt - 5 * 60 * 1000) return this.token;
    if (!s.clientId || !s.clientSecret) throw new Error(t('محتاج Client ID و Client Secret في الإعدادات'));
    const res = await fetch(`https://${this.domain()}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: s.clientId, client_secret: s.clientSecret }),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = null; }
    if (!res.ok || !json?.access_token) {
      const msg = json?.error_description || json?.error || text.slice(0, 200);
      throw new Error(t('فشل الحصول على توكن من Shopify ({status}): {msg}', { status: res.status, msg }));
    }
    this.token = json.access_token;
    this.tokenExpiresAt = Date.now() + (Number(json.expires_in) || 86399) * 1000;
    return this.token;
  }

  async graphql(query, variables = {}, attempt = 0) {
    const s = this.getSettings();
    const token = await this.accessToken();
    const res = await fetch(`https://${this.domain()}/admin/api/${s.apiVersion || '2026-10'}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401 && s.authMode !== 'token' && attempt === 0) {
      this.resetToken(); // token expired early → get a new one and retry once
      return this.graphql(query, variables, attempt + 1);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await sleep(1000 * (attempt + 1));
      return this.graphql(query, variables, attempt + 1);
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(t('رد غير متوقع من Shopify ({status}): {text}', { status: res.status, text: text.slice(0, 200) })); }
    if (json.errors?.length) {
      if (json.errors.some((e) => e.extensions?.code === 'THROTTLED') && attempt < 5) {
        await sleep(1500 * (attempt + 1));
        return this.graphql(query, variables, attempt + 1);
      }
      throw new Error('Shopify: ' + json.errors.map((e) => e.message).join(' | '));
    }
    if (!res.ok) throw new Error(`Shopify HTTP ${res.status}`);
    return json.data;
  }

  static userErrors(payload, label) {
    const errs = payload?.userErrors || [];
    if (errs.length) throw new Error(`${label}: ${errs.map((e) => (e.field ? e.field.join('.') + ': ' : '') + e.message).join(' | ')}`);
  }

  async shopInfo() {
    const d = await this.graphql(`{ shop { name currencyCode myshopifyDomain } }`);
    return d.shop;
  }

  /** All orders matching a search query (paginated). */
  async ordersByQuery(search, { maxPages = 40 } = {}) {
    const out = [];
    let after = null;
    for (let page = 0; page < maxPages; page++) {
      const d = await this.graphql(
        `query($q: String!, $after: String) {
          orders(first: 50, after: $after, query: $q, sortKey: UPDATED_AT) {
            nodes { ${ORDER_FIELDS} }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { q: search, after }
      );
      out.push(...d.orders.nodes.map(normalizeOrder));
      if (!d.orders.pageInfo.hasNextPage) break;
      after = d.orders.pageInfo.endCursor;
    }
    return out;
  }

  /**
   * Variant ids and Shopify's unit cost for the orders' lines (same order and filter as items).
   * Needs read_products or read_inventory, which the order sync does not: callers treat a refusal
   * as "no Shopify costs". Returns Map order id → [{ variantId, unitCost }].
   */
  async lineItemCosts(ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += 25) {
      const d = await this.graphql(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id lineItems(first: 50) { nodes {
          quantity currentQuantity variant { legacyResourceId inventoryItem { unitCost { amount } } } } } } } }`, { ids: ids.slice(i, i + 25) });
      for (const n of d.nodes || []) {
        if (!n || !n.id) continue;
        out.set(n.id, (n.lineItems?.nodes || []).filter((li) => (li.currentQuantity ?? li.quantity) > 0).map((li) => ({
          variantId: li.variant?.legacyResourceId || '',
          unitCost: li.variant?.inventoryItem?.unitCost?.amount ?? null,
        })));
      }
    }
    return out;
  }

  /** satr.manual_posting as Shopify holds it now, per order gid (missing orders are left out). */
  async manualPostingFlags(ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += 50) {
      const d = await this.graphql(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id manualPosting: metafield(namespace: "satr", key: "manual_posting") { value } } } }`, {
        ids: ids.slice(i, i + 50),
      });
      for (const n of d.nodes || []) if (n && n.id) out.set(n.id, n.manualPosting?.value === 'true');
    }
    return out;
  }

  async ordersByIds(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const d = await this.graphql(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { ${ORDER_FIELDS} } } }`, {
        ids: ids.slice(i, i + 50),
      });
      out.push(...d.nodes.filter((n) => n && n.id).map(normalizeOrder));
    }
    return out;
  }

  /** Orders by number (e.g. from a courier statement): "1023" → #1023. */
  async ordersByNumbers(numbers) {
    const clean = [...new Set(numbers.map((n) => String(n).replace(/\D/g, '')).filter(Boolean))];
    const out = [];
    for (let i = 0; i < clean.length; i += 25) {
      const q = clean.slice(i, i + 25).map((n) => `name:#${n}`).join(' OR ');
      out.push(...(await this.ordersByQuery(q)));
    }
    return out;
  }

  async order(id) {
    const [o] = await this.ordersByIds([id]);
    if (!o) throw new Error(t('الأوردر مش موجود في Shopify'));
    return o;
  }

  /**
   * Set an order's deposit (o = the order as synced). Refuses an amount above the order total.
   * Adds the new deposit-X tag first, then removes the other deposit tags: the one accepted
   * exception to "tags are only added", so a typo (2000 instead of 200) can be corrected.
   * If the removal fails the largest tag still wins, so nothing is lost; the error is shown.
   */
  async setDeposit(o, amount, wallet = '') {
    const n = Number(String(amount ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[٬,\s]/g, ''));
    if (!Number.isFinite(n) || n <= 0) throw new Error(t('مبلغ العربون غير صالح'));
    if (n > Number(o.total) + 0.001) throw new Error(t('العربون أكبر من إجمالي الأوردر ({total})', { total: o.total }));
    const tag = `deposit-${Number.isInteger(n) ? String(n) : n.toFixed(2)}`;
    // The wallet and the day (for the books) go before the tag, so the sync that sees the tag knows both.
    await this.setOrderMetafields(o.id, { ...(wallet ? { deposit_wallet: wallet } : {}), deposit_at: cairoToday() });
    await this.addTags(o.id, [tag]);
    const old = (o.tags || []).filter((x) => /^deposit-\d/i.test(String(x).trim()) && String(x).trim().toLowerCase() !== tag);
    if (old.length) await this.removeTags(o.id, old);
    return tag;
  }

  /** Used only for deposit corrections (setDeposit). */
  async removeTags(id, tags) {
    const d = await this.graphql(
      `mutation($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { node { id } userErrors { field message } } }`,
      { id, tags }
    );
    ShopifyClient.userErrors(d.tagsRemove, t('شيل تاج العربون القديم'));
    return d.tagsRemove.node;
  }

  /** Adds tags (removing is only for deposit corrections, see setDeposit). */
  async addTags(id, tags) {
    const d = await this.graphql(
      `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } } }`,
      { id, tags }
    );
    ShopifyClient.userErrors(d.tagsAdd, t('إضافة التاج'));
    return d.tagsAdd.node;
  }

  async setBhArea(orderId, area) {
    const d = await this.graphql(
      `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { metafields { id } userErrors { field message code } } }`,
      { m: [{ ownerId: orderId, namespace: 'satr', key: 'bh_area', type: 'single_line_text_field', value: area }] }
    );
    ShopifyClient.userErrors(d.metafieldsSet, t('حفظ المنطقة'));
  }

  /** Write satr.* metafields on an order: { key: value } with types from lifecycle.METAFIELD_TYPES. */
  async setOrderMetafields(orderId, values) {
    const metafields = Object.entries(values).map(([key, value]) => ({
      ownerId: orderId,
      namespace: 'satr',
      key,
      type: METAFIELD_TYPES[key] || 'single_line_text_field',
      value: String(value),
    }));
    if (!metafields.length) return;
    const d = await this.graphql(
      `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { metafields { id } userErrors { field message code } } }`,
      { m: metafields }
    );
    ShopifyClient.userErrors(d.metafieldsSet, t('حفظ بيانات الأوردر'));
  }

  /**
   * Apply one lifecycle step (from lifecycle.planAction): metafields first, then the tag.
   * The tag is the state, so if the metafields fail nothing has changed.
   */
  async applyLifecycle(orderId, plan) {
    await this.setOrderMetafields(orderId, plan.metafields || {});
    if (plan.tags && plan.tags.length) await this.addTags(orderId, plan.tags);
  }

  /** The store's primary location (where returned pieces go back). Cached per client. */
  async primaryLocation() {
    if (!this._location) {
      const d = await this.graphql(`{ location { id name } }`);
      if (!d.location) throw new Error(t('مش لاقي المخزن الأساسي في Shopify'));
      this._location = d.location;
    }
    return this._location;
  }

  /**
   * Put an order's pieces back in stock at the primary location. Idempotent twice over:
   * an order whose satr.restocked metafield is true is skipped, and the inventory change carries
   * an idempotency key derived from the order id, so a retry after a failure never adds twice.
   * Returns the number of pieces added back.
   */
  async restockOrder(orderId) {
    const d = await this.graphql(
      `query($id: ID!) { order(id: $id) {
        id name restocked: metafield(namespace: "satr", key: "restocked") { value }
        lineItems(first: 100) { nodes { currentQuantity variant { inventoryItem { id tracked } } } }
      } }`,
      { id: orderId }
    );
    const o = d.order;
    if (!o) throw new Error(t('الأوردر مش موجود في Shopify'));
    if (o.restocked?.value === 'true') return { pieces: 0, already: true };
    const perItem = new Map();
    for (const li of o.lineItems.nodes) {
      const item = li.variant?.inventoryItem;
      if (!item || !item.tracked || !(li.currentQuantity > 0)) continue;
      perItem.set(item.id, (perItem.get(item.id) || 0) + li.currentQuantity);
    }
    let pieces = 0;
    if (perItem.size) {
      const loc = await this.primaryLocation();
      const key = uuidFrom(`satr-restock:${orderId}`);
      const r = await this.graphql(
        `mutation($input: InventoryAdjustQuantitiesInput!, $key: String!) {
          inventoryAdjustQuantities(input: $input) @idempotent(key: $key) { userErrors { field message } inventoryAdjustmentGroup { createdAt } }
        }`,
        {
          key,
          input: {
            reason: 'restock',
            name: 'available',
            referenceDocumentUri: `gid://shopify/Order/${String(orderId).split('/').pop()}`,
            changes: [...perItem].map(([inventoryItemId, delta]) => ({ inventoryItemId, locationId: loc.id, delta, changeFromQuantity: null })),
          },
        }
      );
      ShopifyClient.userErrors(r.inventoryAdjustQuantities, t('إرجاع القطع للمخزون'));
      pieces = [...perItem.values()].reduce((a, b) => a + b, 0);
    }
    await this.setOrderMetafields(orderId, { restocked: 'true' });
    return { pieces, already: false };
  }

  async products() {
    const out = [];
    let after = null;
    for (let page = 0; page < 20; page++) {
      const d = await this.graphql(
        `query($after: String) {
          products(first: 50, after: $after, query: "status:active", sortKey: TITLE) {
            nodes {
              id title
              featuredMedia { preview { image { url(transform: { maxWidth: 120 }) } } }
              options { name values }
              variants(first: 100) { nodes { id title price availableForSale selectedOptions { name value } } }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { after }
      );
      for (const p of d.products.nodes) {
        out.push({
          id: p.id,
          title: p.title,
          image: p.featuredMedia?.preview?.image?.url || '',
          options: (p.options || []).filter((o) => !(o.name === 'Title' && o.values.length === 1 && o.values[0] === 'Default Title')),
          variants: p.variants.nodes.map((v) => ({
            id: v.id,
            title: v.title,
            price: parseFloat(v.price),
            available: v.availableForSale,
            options: Object.fromEntries((v.selectedOptions || []).map((o) => [o.name, o.value])),
          })),
        });
      }
      if (!d.products.pageInfo.hasNextPage) break;
      after = d.products.pageInfo.endCursor;
    }
    return out;
  }

  async fulfillmentTermsTemplate() {
    const d = await this.graphql(`{ paymentTermsTemplates { id name paymentTermsType dueInDays } }`);
    const tpl = (d.paymentTermsTemplates || []).find((x) => x.paymentTermsType === 'FULFILLMENT');
    if (!tpl) throw new Error(t('مش لاقي قالب شروط الدفع "Due on fulfillment" (FULFILLMENT) في المتجر'));
    return tpl;
  }

  /**
   * Message order: draftOrderCreate with "Due on fulfillment" payment terms → draftOrderComplete.
   * Never marks the order as paid. If payment terms can't be set, stops before completing.
   */
  async createMessageOrder(input) {
    const template = await this.fulfillmentTermsTemplate();
    const created = await this.graphql(
      `mutation($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder { id name totalPriceSet { shopMoney { amount } } paymentTerms { id paymentTermsType } }
          userErrors { field message }
        }
      }`,
      { input: { ...input, paymentTerms: { paymentTermsTemplateId: template.id } } }
    );
    ShopifyClient.userErrors(created.draftOrderCreate, t('إنشاء الدرافت'));
    const draft = created.draftOrderCreate.draftOrder;
    if (!draft?.paymentTerms || draft.paymentTerms.paymentTermsType !== 'FULFILLMENT') {
      throw new Error(
        t('اتعمل درافت {name} لكن شروط الدفع (Due on fulfillment) ما اتحطتش — وقفت ومكملتش الأوردر عشان ميتسجلش مدفوع. راجع صلاحية write_payment_terms.', { name: draft?.name || '' })
      );
    }
    const done = await this.graphql(
      `mutation($id: ID!) {
        draftOrderComplete(id: $id) {
          draftOrder { id order { id name displayFinancialStatus } }
          userErrors { field message }
        }
      }`,
      { id: draft.id }
    );
    ShopifyClient.userErrors(done.draftOrderComplete, t('إكمال الدرافت {name}', { name: draft.name }));
    const order = done.draftOrderComplete.draftOrder?.order;
    if (!order) throw new Error(t('الدرافت {name} ما اتحولش لأوردر', { name: draft.name }));
    return { draftName: draft.name, orderId: order.id, orderName: order.name, financialStatus: order.displayFinancialStatus };
  }
}

/** Deterministic UUID-shaped key from a string (same input → same key), for @idempotent. */
function uuidFrom(s) {
  const h = crypto.createHash('sha1').update(s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

module.exports = { ShopifyClient, normalizeOrder, ORDER_FIELDS, uuidFrom, cairoToday };
