'use strict';
// Catalyst Data Store access layer (replaces Postgres).
// Every call takes the Express req: the Catalyst SDK initialises from it.
const catalyst = require('zcatalyst-sdk-node');

const IST_MS = 5.5 * 3600 * 1000;

function app(req) {
  return catalyst.initialize(req);
}

function esc(v) {
  return String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// ZCQL returns [{ tableName: { col: value } }] — unwrap to plain rows.
async function select(req, sql) {
  const res = await app(req).zcql().executeZCQLQuery(sql);
  const out = [];
  for (const r of res || []) {
    const k = Object.keys(r)[0];
    out.push(r[k]);
  }
  return out;
}

function table(req, name) {
  return app(req).datastore().table(name);
}

// Catalyst CloudScale Search (full-text over the indexed columns).
function search(req) {
  return app(req).search();
}

// Catalyst Cache (default segment).
function cache(req) {
  return app(req).cache().segment();
}

// Data Store datetimes are in the project timezone (IST) as "2026-12-31 18:10:28:320".
function parseDT(v) {
  if (!v) return null;
  if (v instanceof Date) return v;
  let raw = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) raw += 'T00:00:00'; // date-only column (metrics_daily.day)
  const s = raw.replace(/:(\d{3})$/, '.$1').replace(' ', 'T');
  const d = new Date(s + '+05:30');
  return isNaN(d.getTime()) ? null : d;
}

function fmtDT(d) {
  if (!d) return null;
  const x = new Date(d);
  if (isNaN(x.getTime())) return null;
  const ist = new Date(x.getTime() + IST_MS);
  const p = (n) => String(n).padStart(2, '0');
  return ist.getUTCFullYear() + '-' + p(ist.getUTCMonth() + 1) + '-' + p(ist.getUTCDate()) + ' ' +
    p(ist.getUTCHours()) + ':' + p(ist.getUTCMinutes()) + ':' + p(ist.getUTCSeconds());
}

function istKey(d) {
  return new Date(new Date(d).getTime() + IST_MS).toISOString().slice(0, 10);
}

module.exports = { select, table, search, cache, esc, parseDT, fmtDT, istKey, IST_MS };
