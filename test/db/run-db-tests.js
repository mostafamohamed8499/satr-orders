/* Database tests: apply supabase/migrations to a fresh in-memory Postgres (PGlite) and run
 * test/db/ledger-tests.sql. Nothing touches a real Supabase project.
 * Used by test/run-tests.js; also runnable alone: node test/db/run-db-tests.js */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const MIGRATIONS = path.join(ROOT, 'supabase', 'migrations');

/** A fresh in-memory Postgres with the Supabase shim and every migration applied. */
async function freshDb() {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(fs.readFileSync(path.join(__dirname, 'supabase-shim.sql'), 'utf8'));
  for (const f of fs.readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) {
    try {
      await db.exec(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
    } catch (e) {
      await db.close();
      throw new Error(`migration ${f} failed: ${e.message}`);
    }
  }
  return db;
}

/** Returns { passed, failed, results: [{ n, name, ok, got?, expected? }] }. */
async function runDbTests() {
  const db = await freshDb();
  try {
    try {
      await db.exec(fs.readFileSync(path.join(__dirname, 'ledger-tests.sql'), 'utf8'));
    } catch (e) {
      const m = /SATR_DB_TESTS (\{[\s\S]*\})/.exec(e.message || '');
      if (m) return JSON.parse(m[1]);
      throw e;
    }
    throw new Error('ledger-tests.sql finished without its report (it must always roll back)');
  } finally {
    await db.close();
  }
}

module.exports = { runDbTests, freshDb };

if (require.main === module) {
  runDbTests().then((rep) => {
    for (const r of rep.results) console.log(`${r.ok ? '✓' : '✗'} ${r.n}. ${r.name}${r.ok ? '' : `  → ${r.got}${r.expected ? ` (expected ${r.expected})` : ''}`}`);
    console.log(`\n${rep.passed} passed, ${rep.failed} failed`);
    process.exit(rep.failed ? 1 : 0);
  }, (e) => { console.error(e); process.exit(1); });
}
