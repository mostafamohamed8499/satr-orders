// Extracts the AreasView list from assets/UploadOrders.xlsx into assets/areas.json
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');

(async () => {
  const buf = fs.readFileSync(path.join(__dirname, '..', 'assets', 'UploadOrders.xlsx'));
  const zip = await JSZip.loadAsync(buf);
  const sst = await zip.file('xl/sharedStrings.xml').async('string');
  const strings = [...sst.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    decode([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  const sheet = await zip.file('xl/worksheets/sheet2.xml').async('string');
  const areas = [];
  for (const m of sheet.matchAll(/<c r="A(\d+)"[^>]*t="s"[^>]*><v>(\d+)<\/v><\/c>/g)) {
    if (+m[1] >= 2) areas.push(strings[+m[2]]);
  }
  fs.writeFileSync(path.join(__dirname, '..', 'assets', 'areas.json'), JSON.stringify(areas, null, 0));
  console.log('areas:', areas.length);
})();
