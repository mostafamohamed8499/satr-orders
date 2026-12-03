/*
 * Black Horse sheet writer.
 * Edits the template's XML directly (sheet1.xml rows as inlineStr cells, Table1 range, dimension,
 * data-validation sqref). Every other part of the workbook is copied byte-for-byte.
 */
'use strict';
const JSZip = require('jszip');
const { t } = require('../shared/i18n');

const COLS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
// Cell styles used by the template's empty data row (row 2).
const STYLES = { A: 1, B: 1, C: 2, D: 1, E: 1, F: 1, G: 1, H: 1, I: 2, J: 3 };
const NUMERIC = new Set(['I', 'J']); // الكمية, قيمة الشحنة

function xmlEscape(value) {
  return String(value == null ? '' : value)
    // strip characters that are illegal in XML 1.0
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cell(col, rowNum, value) {
  const ref = `${col}${rowNum}`;
  const s = STYLES[col];
  if (NUMERIC.has(col)) {
    const n = Number(value);
    if (value !== '' && value != null && Number.isFinite(n)) return `<c r="${ref}" s="${s}"><v>${n}</v></c>`;
  }
  if (value === '' || value == null) return `<c r="${ref}" s="${s}"/>`;
  return `<c r="${ref}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
}

/**
 * rows: [{ code, sender, name, phone, notes, area, address, content, qty, value }]
 * Column order: كود التاجر | اسم الراسل | اسم المستلم | موبايل المستلم | ملاحظات | المنطقة | العنوان | محتوى الشحنة | الكمية | قيمة الشحنة
 */
async function buildBlackHorseWorkbook(templateBuffer, rows) {
  if (!rows.length) throw new Error(t('مفيش أوردرات للتصدير'));
  const zip = await JSZip.loadAsync(templateBuffer);
  const lastRow = rows.length + 1;

  // ---- sheet1.xml ----
  const sheetPath = 'xl/worksheets/sheet1.xml';
  let sheet = await zip.file(sheetPath).async('string');

  const rowXml = rows
    .map((r, i) => {
      const n = i + 2;
      const values = [r.code, r.sender, r.name, r.phone, r.notes, r.area, r.address, r.content, r.qty, r.value];
      return `<row r="${n}" spans="1:10" x14ac:dyDescent="0.25">${COLS.map((c, k) => cell(c, n, values[k])).join('')}</row>`;
    })
    .join('');

  // Keep the header row (row 1) exactly as in the template, replace everything after it.
  const header = sheet.match(/<row r="1"[\s\S]*?<\/row>/);
  if (!header) throw new Error(t('القالب مش مظبوط: صف العناوين مش موجود'));
  sheet = sheet.replace(/<sheetData>[\s\S]*<\/sheetData>/, `<sheetData>${header[0]}${rowXml}</sheetData>`);
  sheet = sheet.replace(/<dimension ref="[^"]*"\/>/, `<dimension ref="A1:J${lastRow}"/>`);
  // Data validation (area dropdown from AreasView) on every data row.
  sheet = sheet.replace(/<xm:sqref>[^<]*<\/xm:sqref>/, `<xm:sqref>F2:F${lastRow}</xm:sqref>`);
  // Move the selection to A2 so the file opens at the start of the data.
  sheet = sheet.replace(/<selection [^/]*\/>/, '<selection activeCell="A2" sqref="A2"/>');
  zip.file(sheetPath, sheet);

  // ---- table1.xml (Table1 range + its autoFilter) ----
  const tablePath = 'xl/tables/table1.xml';
  let table = await zip.file(tablePath).async('string');
  table = table.replace(/(<table [^>]*\bref=")A1:J\d+(")/, `$1A1:J${lastRow}$2`);
  table = table.replace(/(<autoFilter ref=")A1:J\d+(")/, `$1A1:J${lastRow}$2`);
  zip.file(tablePath, table);

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

module.exports = { buildBlackHorseWorkbook, xmlEscape };
