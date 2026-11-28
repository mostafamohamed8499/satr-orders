/*
 * Black Horse shipping prices (from their price list, Nov 2026).
 * Keys are either a governorate exactly as in AreasView, or a full area "( المحافظة ) المنطقة"
 * when that area costs something different from its governorate.
 * These are only the starting values: the prices are edited in Settings.
 */
(function (root) {
  'use strict';
  const RATES = {
    // governorates
    'القاهرة': 65,
    'الجيزة': 65,
    'اطراف القاهرة و الجيزة': 75, // October, Zayed, 5th Settlement, Madinaty, Shorouk, Obour, ...
    'القاهرة الجديدة': 75,
    'الاسكندرية': 85,
    'الغربية': 85,
    'الدقهليه': 85,
    'القليوبية': 85,
    'السويس': 85,
    'الاسماعيلية': 90,
    'بورسعيد': 90,
    'المنوفية': 90,
    'الشرقية': 90,
    'دمياط': 90,
    'البحيره': 90,
    'كفر الشيخ': 90,
    'المنيا': 105,
    'بنى سويف': 105,
    'سوهاج': 105,
    'الفيوم': 105,
    'اسيوط': 105,
    'الاقصر': 120,
    'قنا': 120,
    'اسوان': 120,
    'البحر الاحمر': 170, // Hurghada
    'مطروح': 150, // Sahel + Matrouh

    // areas priced differently from their governorate
    '( اطراف القاهرة و الجيزة ) التجمع الاول': 70,
    '( اطراف القاهرة و الجيزة ) الرحاب': 70,
    '( القاهرة ) حلوان': 70,
    '( القاهرة ) اطلس حلوان': 70,
    '( القاهرة ) الكبيرتاج - حلوان': 70,
    '( القاهرة ) حدايق حلوان': 70,
    '( القاهرة ) شارع مصر حلوان الزراعى': 70,
    '( القاهرة ) المقطم': 70,
    '( الجيزة ) 6 اكتوبر': 75,
    '( الجيزة ) المنوات': 75,
    '( الجيزة ) كرداسه': 75,
    '( الجيزة ) ناهيا البلد': 75,
    '( القليوبية ) منشاه القناطر': 75,
    '( اطراف القاهرة و الجيزة ) الحوامديه': 80,
    '( اطراف القاهرة و الجيزة ) البدرشين': 80,
    '( اطراف القاهرة و الجيزة ) حدائق اكتوبر': 80,
    '( اطراف القاهرة و الجيزة ) الصف': 105,
    '( اطراف القاهرة و الجيزة ) العياط': 105,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = RATES;
  else root.SatrBlackHorseRates = RATES;
})(typeof window !== 'undefined' ? window : globalThis);
