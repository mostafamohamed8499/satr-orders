/* Black Horse area matching. Works in Node (require) and in the renderer (<script>). */
(function (root) {
  'use strict';

  // Arabic normalization: أ/إ/آ→ا, ة→ه, ى→ي, plus diacritics/tatweel removal and space cleanup.
  function normalizeArabic(input) {
    return String(input || '')
      .toLowerCase()
      .replace(/[ً-ْٰـ]/g, '') // tashkeel + tatweel
      .replace(/[أإآٱ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[،,.\-_/\\()|:;"'`]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Shopify province code / English name → Arabic governorate as written in AreasView.
  const PROVINCES = {
    C: 'القاهرة', CAIRO: 'القاهرة',
    GZ: 'الجيزة', GIZA: 'الجيزة',
    ALX: 'الاسكندرية', ALEXANDRIA: 'الاسكندرية',
    SU: 'اطراف القاهرة و الجيزة', '6TH OF OCTOBER': 'اطراف القاهرة و الجيزة',
    HU: 'القاهرة', HELWAN: 'القاهرة',
    KB: 'القليوبية', QALYUBIA: 'القليوبية',
    SHR: 'الشرقية', 'AL SHARQIA': 'الشرقية', SHARQIA: 'الشرقية',
    DK: 'الدقهليه', DAKAHLIA: 'الدقهليه',
    GH: 'الغربية', GHARBIA: 'الغربية',
    MNF: 'المنوفية', MONUFIA: 'المنوفية',
    BH: 'البحيره', BEHEIRA: 'البحيره',
    KFS: 'كفر الشيخ', 'KAFR EL-SHEIKH': 'كفر الشيخ', 'KAFR EL SHEIKH': 'كفر الشيخ',
    DT: 'دمياط', DAMIETTA: 'دمياط',
    PTS: 'بورسعيد', 'PORT SAID': 'بورسعيد',
    IS: 'الاسماعيلية', ISMAILIA: 'الاسماعيلية',
    SUZ: 'السويس', SUEZ: 'السويس',
    FYM: 'الفيوم', FAIYUM: 'الفيوم',
    BNS: 'بنى سويف', 'BENI SUEF': 'بنى سويف',
    MN: 'المنيا', MINYA: 'المنيا',
    AST: 'اسيوط', ASYUT: 'اسيوط',
    SHG: 'سوهاج', SOHAG: 'سوهاج',
    KN: 'قنا', QENA: 'قنا',
    LX: 'الاقصر', LUXOR: 'الاقصر',
    ASN: 'اسوان', ASWAN: 'اسوان',
    BA: 'البحر الاحمر', 'RED SEA': 'البحر الاحمر',
    WAD: 'الوادي الجديد', 'NEW VALLEY': 'الوادي الجديد',
    MT: 'مطروح', MATROUH: 'مطروح',
    SIN: 'شمال سيناء', 'NORTH SINAI': 'شمال سيناء',
    JS: 'جنوب سيناء', 'SOUTH SINAI': 'جنوب سيناء',
  };

  // Common English / colloquial spellings → Arabic text that appears in AreasView.
  // Common English / colloquial spellings → Arabic text that appears in AreasView.
  // Only used when nothing matched directly.
  const ALIASES = [
    [/nasr ?city/, 'مدينه نصر'],
    [/maadi/, 'المعادي'],
    [/heliopolis|masr el ?gedida/, 'مصر الجديده'],
    [/new cairo|tagamo?u?a?|fifth settlement/, 'التجمع الخامس'],
    [/التجمع$|^التجمع /, 'التجمع الخامس'],
    [/zayed|^زايد$/, 'الشيخ زايد'],
    [/october|^اكتوبر$|^6 اكتوبر$/, 'السادس من اكتوبر'],
    [/dokki/, 'الدقي'],
    [/mohandess?in/, 'المهندسين'],
    [/haram/, 'الهرم'],
    [/faisal/, 'فيصل'],
    [/zamalek/, 'الزمالك'],
    [/mokattam/, 'المقطم'],
    [/rehab/, 'الرحاب'],
    [/shorouk/, 'الشروق'],
    [/obour/, 'العبور'],
    [/smouha/, 'سموحه'],
    [/mansoura/, 'المنصوره'],
    [/tanta/, 'طنطا'],
    [/zagazig/, 'الزقازيق'],
    [/hurghada/, 'الغردقه'],
    [/helwan/, 'حلوان'],
  ];

  const CAIRO_GIZA = new Set(['القاهره', 'الجيزه']);
  const OUTSKIRTS = normalizeArabic('اطراف القاهرة و الجيزة');

  function parseAreas(list) {
    return list.map((full) => {
      const m = full.match(/^\s*\(\s*(.+?)\s*\)\s*(.*?)\s*$/);
      const gov = m ? m[1] : '';
      const area = m ? m[2] : full.trim();
      return { full, gov, area, nGov: normalizeArabic(gov), nArea: normalizeArabic(area) };
    });
  }

  function resolveProvince(province, provinceCode) {
    const code = String(provinceCode || '').toUpperCase().replace(/^EG-/, '');
    if (PROVINCES[code]) return normalizeArabic(PROVINCES[code]);
    const p = String(province || '').trim();
    if (PROVINCES[p.toUpperCase()]) return normalizeArabic(PROVINCES[p.toUpperCase()]);
    return normalizeArabic(p.replace(/^محافظ[هة]\s*/, ''));
  }

  function containsWord(hay, needle) {
    if (!needle || needle.length < 2) return false;
    return (' ' + hay + ' ').includes(' ' + needle + ' ');
  }

  const stripAl = (w) => (w.length > 4 && w.startsWith('ال') ? w.slice(2) : w);
  const tokens = (s) => s.split(' ').filter((w) => w.length > 1).map(stripAl);

  // Is this governorate allowed for the customer's province?
  function govAllowed(nGov, nProv, knownGovs) {
    if (!nProv || !knownGovs.has(nProv)) return true; // unknown province → search everywhere
    return nGov === nProv || (nGov === OUTSKIRTS && CAIRO_GIZA.has(nProv));
  }

  function bestMatch(parsed, nProv, nCity, nAddr, knownGovs) {
    let best = null;
    const cityTokens = new Set(tokens(nCity + ' ' + nAddr));
    const cityIsGeneric = nCity === nProv || !nCity;
    for (const a of parsed) {
      if (!govAllowed(a.nGov, nProv, knownGovs)) continue;
      let score = 0;
      const isCapital = a.nArea === a.nGov;
      if (a.nArea && nCity === a.nArea) score += cityIsGeneric || isCapital ? 25 : 100;
      else if (containsWord(nCity, a.nArea)) score += (isCapital ? 15 : 60) + a.nArea.length;
      else if (containsWord(nAddr, a.nArea)) score += (isCapital ? 10 : 30) + a.nArea.length;
      else {
        // fuzzy: most words of the area name appear in city/address (handles small spelling differences)
        const at = tokens(a.nArea);
        if (at.length >= 2) {
          const shared = at.filter((w) => cityTokens.has(w)).length;
          if (shared / at.length >= 0.6) score += 15 + shared * 5;
        }
      }
      if (score === 0) continue;
      if (nProv && a.nGov === nProv) score += 50;
      else if (nProv && a.nGov === OUTSKIRTS) score += 40;
      if (!best || score > best.score) best = { area: a.full, score };
    }
    return best;
  }

  /**
   * Guess the Black Horse area for an address.
   * Returns { area, score, confident } — area is the exact AreasView string (with leading space).
   */
  function guessArea(parsed, { province, provinceCode, city, address } = {}) {
    if (!parsed.length) return { area: '', score: 0, confident: false };
    const nProv = resolveProvince(province, provinceCode);
    const nCity = normalizeArabic(city);
    const nAddr = normalizeArabic(address);
    const knownGovs = parsed._govs || (parsed._govs = new Set(parsed.map((a) => a.nGov)));

    let best = bestMatch(parsed, nProv, nCity, nAddr, knownGovs);
    if (!best) {
      let aCity = nCity;
      let aAddr = nAddr;
      for (const [re, ar] of ALIASES) {
        if (re.test(nCity)) aCity += ' ' + normalizeArabic(ar);
        if (re.test(nAddr)) aAddr += ' ' + normalizeArabic(ar);
      }
      if (aCity !== nCity || aAddr !== nAddr) best = bestMatch(parsed, nProv, aCity, aAddr, knownGovs);
    }
    if (best) return { area: best.area, score: best.score, confident: best.score >= 80 };

    // Fallback: the governorate's own "capital" entry, else its first area.
    const inGov = parsed.filter((a) => a.nGov === nProv);
    if (inGov.length) {
      const capital = inGov.find((a) => a.nArea === a.nGov) || inGov[0];
      return { area: capital.full, score: 1, confident: false };
    }
    return { area: '', score: 0, confident: false };
  }

  /** Simple search for the dropdown: every query word must appear in the normalized entry. */
  function searchAreas(parsed, query, limit = 60) {
    const words = normalizeArabic(query).split(' ').filter(Boolean);
    if (!words.length) return parsed.slice(0, limit).map((a) => a.full);
    const out = [];
    for (const a of parsed) {
      const hay = a.nGov + ' ' + a.nArea;
      if (words.every((w) => hay.includes(w))) {
        out.push(a.full);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  /** Black Horse governorates in a friendly order (Cairo / Giza / outskirts / Alex first). */
  function governorates(parsed) {
    const seen = new Map();
    for (const a of parsed) if (a.gov && !seen.has(a.nGov)) seen.set(a.nGov, a.gov.trim());
    const first = ['القاهره', 'الجيزه', OUTSKIRTS, 'الاسكندريه'];
    const list = [...seen.entries()];
    list.sort((x, y) => {
      const ix = first.indexOf(x[0]);
      const iy = first.indexOf(y[0]);
      if (ix !== -1 || iy !== -1) return (ix === -1 ? 99 : ix) - (iy === -1 ? 99 : iy);
      return x[1].localeCompare(y[1], 'ar');
    });
    return list.map(([, g]) => g);
  }

  /**
   * Shipping price for an address: find its Black Horse governorate (from the area guess when it
   * found a real match — so 6 October / Zayed / New Cairo land in the outskirts price — otherwise
   * from the province), then look it up in rates { governorate: price }.
   * Returns { gov, price } — price is null when that governorate has no price set.
   */
  const isAreaKey = (k) => /^\s*\(/.test(k);
  const areaKey = (full) => String(full).trim().replace(/\s+/g, ' ');

  function shippingFor(parsed, rates, addr = {}) {
    const govRates = new Map();
    const areaRates = new Map();
    for (const [k, p] of Object.entries(rates || {})) {
      if (isAreaKey(k)) areaRates.set(areaKey(k), p);
      else govRates.set(normalizeArabic(k), p);
    }
    let gov = '';
    let area = '';
    const g = guessArea(parsed, addr);
    if (g.area && g.score > 1) {
      const a = parsed.find((x) => x.full === g.area);
      gov = a.gov.trim();
      area = a.area.trim();
      const ap = areaRates.get(areaKey(a.full));
      if (ap != null) return { gov, area, price: Number(ap), byArea: true };
    }
    if (!gov) {
      const nProv = resolveProvince(addr.province, addr.provinceCode);
      const hit = parsed.find((a) => a.nGov === nProv);
      if (hit) gov = hit.gov.trim();
    }
    if (!gov) return { gov: '', area, price: null, byArea: false };
    const price = govRates.get(normalizeArabic(gov));
    return { gov, area, price: price == null ? null : Number(price), byArea: false };
  }

  const api = { normalizeArabic, parseAreas, guessArea, searchAreas, resolveProvince, governorates, shippingFor, isAreaKey, areaKey };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SatrAreas = api;
})(typeof window !== 'undefined' ? window : globalThis);
