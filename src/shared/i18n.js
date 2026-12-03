/*
 * Interface language: Arabic (the source text) or English.
 * Works in Node (main process) and in the renderer (<script>), like orders.js.
 *
 *   t('اتعمل الأوردر {name} ✓', { name })   → the English text when the language is English
 *   translateTree(el)                       → swaps every Arabic text node / placeholder / title /
 *                                             aria-label in el that has an exact English entry
 *   watch(root)                             → keeps doing that for content added later
 *
 * Arabic stays the source of truth: a string with no English entry is shown in Arabic.
 * Elements (and their children) marked data-no-i18n are never touched (customer data, sheet headers).
 * Customer-facing output — the WhatsApp message and the printed label — is not translated.
 */
(function (root) {
  'use strict';

  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const AR = /[؀-ۿ]/;

  let lang = 'ar';
  let en = {};
  let html = {};

  function setDictionary(strings, htmlBlocks) {
    en = {};
    for (const [k, v] of Object.entries(strings || {})) en[norm(k)] = v;
    html = htmlBlocks || {};
  }

  const setLang = (l) => { lang = l === 'en' ? 'en' : 'ar'; };
  const getLang = () => lang;
  const isEn = () => lang === 'en';

  function fill(s, vars) {
    return vars ? String(s).replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : m)) : String(s);
  }

  /** Translate one interface string; {name} placeholders are filled from vars in both languages. */
  function t(s, vars) {
    if (lang === 'en') {
      const hit = en[norm(s)];
      if (hit != null) return fill(hit, vars);
    }
    return fill(s, vars);
  }

  // ---- DOM (renderer only) ----
  const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
  const skip = (el) => !!(el && el.closest && el.closest('[data-no-i18n]'));

  function translateText(node) {
    const v = node.nodeValue;
    if (!v || !AR.test(v)) return;
    const hit = en[norm(v)];
    if (hit == null) return;
    const lead = /^\s*/.exec(v)[0];
    const trail = /\s*$/.exec(v)[0];
    node.nodeValue = lead + hit + trail;
  }

  function translateAttrs(el) {
    for (const a of ATTRS) {
      const v = el.getAttribute && el.getAttribute(a);
      if (v && AR.test(v) && en[norm(v)] != null) el.setAttribute(a, en[norm(v)]);
    }
  }

  function translateTree(rootEl) {
    if (lang !== 'en' || !rootEl) return;
    if (rootEl.nodeType === 3) { if (!skip(rootEl.parentElement)) translateText(rootEl); return; }
    if (rootEl.nodeType !== 1 || skip(rootEl)) return;
    for (const el of [rootEl, ...rootEl.querySelectorAll('[data-i18n-html]')]) {
      const key = el.getAttribute && el.getAttribute('data-i18n-html');
      if (key && html[key] != null) el.innerHTML = html[key];
    }
    translateAttrs(rootEl);
    for (const el of rootEl.querySelectorAll('*')) if (!skip(el)) translateAttrs(el);
    const walker = rootEl.ownerDocument.createTreeWalker(rootEl, 4 /* NodeFilter.SHOW_TEXT */);
    let n;
    while ((n = walker.nextNode())) {
      if (n.parentElement && (n.parentElement.tagName === 'SCRIPT' || n.parentElement.tagName === 'STYLE' || n.parentElement.tagName === 'TEXTAREA')) continue;
      if (!skip(n.parentElement)) translateText(n);
    }
  }

  let observer = null;
  function watch(rootEl) {
    if (lang !== 'en' || observer || typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === 'childList') m.addedNodes.forEach((n) => translateTree(n));
        else if (m.type === 'characterData') { if (!skip(m.target.parentElement)) translateText(m.target); }
        else if (m.type === 'attributes' && !skip(m.target)) translateAttrs(m.target);
      }
    });
    observer.observe(rootEl, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }

  const api = { t, setLang, getLang, isEn, setDictionary, translateTree, watch, norm };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeskI18n = api;
})(typeof window !== 'undefined' ? window : globalThis);
