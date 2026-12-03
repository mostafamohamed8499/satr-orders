// Runs in <head> before first paint: reuse the last theme so a dark-mode window never flashes light.
(function () {
  try {
    const t = JSON.parse(localStorage.getItem('theme') || '{}');
    const dark = t.theme === 'dark' || (t.theme !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    if (/^#[0-9a-f]{6}$/i.test(t.brandColor || '')) document.documentElement.style.setProperty('--brand', t.brandColor);
    const lang = localStorage.getItem('lang') === 'en' ? 'en' : 'ar';
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'en' ? 'ltr' : 'rtl';
  } catch {}
})();
