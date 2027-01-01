'use strict';
// Small helpers over the Data Store tables — the "upsert" Postgres gave us.
const ds = require('./ds');

// Data Store can reject a write when several hit the same table at once — retry
// briefly before giving up.
async function withRetry(fn, tries) {
  let last;
  const n = tries || 3;
  for (let i = 0; i < n; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      await new Promise(function (r) { setTimeout(r, 250 * (i + 1)); });
    }
  }
  throw last;
}

// One SELECT per channel instead of one per upload: external_id -> ROWID.
const uploadIndex = new Map();

async function loadUploadIndex(req, channel) {
  const key = String(channel.id);
  if (uploadIndex.has(key)) return uploadIndex.get(key);
  const m = new Map();
  // ZCQL caps LIMIT at 300 — page through with OFFSET for big channels
  for (let offset = 0; offset < 3000; offset += 300) {
    const rows = await ds.select(req,
      'SELECT ROWID, external_id FROM uploads WHERE channel_id = ' + channel.id +
      ' LIMIT 300 OFFSET ' + offset);
    for (const r of rows) m.set(String(r.external_id), String(r.ROWID));
    if (rows.length < 300) break;
  }
  uploadIndex.set(key, m);
  return m;
}

function clearUploadIndex(channelId) { uploadIndex.delete(String(channelId)); }

async function upsertUpload(req, channel, f) {
  const idx = await loadUploadIndex(req, channel);
  const key = String(f.external_id);
  const row = Object.assign(
    { user_id: String(channel.user_id), channel_id: String(channel.id) },
    f, { updated_at: ds.fmtDT(new Date()) });
  // Indexed copy of the searchable text: title + the start of the description.
  // (Catalyst Search cannot index a `text` column, so this varchar carries it.)
  if (row.title !== undefined || row.description !== undefined) {
    row.search_text = ((row.title || '') + ' ' + (row.description || '')).replace(/\s+/g, ' ').trim().slice(0, 250);
  }
  const existing = idx.get(key);
  if (existing) {
    row.ROWID = existing;
    return withRetry(function () { return ds.table(req, 'uploads').updateRow(row); });
  }
  row.created_at = ds.fmtDT(new Date());
  const created = await withRetry(function () { return ds.table(req, 'uploads').insertRow(row); });
  if (created && created.ROWID) idx.set(key, String(created.ROWID));
  return created;
}

async function upsertDaily(req, channelId, day, f) {
  const rows = await ds.select(req,
    "SELECT ROWID FROM metrics_daily WHERE channel_id = " + channelId +
    " AND day = '" + ds.esc(day) + "' LIMIT 1");
  const row = Object.assign({ channel_id: String(channelId), day }, f);
  if (rows.length) {
    row.ROWID = String(rows[0].ROWID);
    return withRetry(function () { return ds.table(req, 'metrics_daily').updateRow(row); });
  }
  return withRetry(function () { return ds.table(req, 'metrics_daily').insertRow(row); });
}

function updateChannel(req, channelId, f) {
  const row = Object.assign({ ROWID: String(channelId) }, f);
  return withRetry(function () { return ds.table(req, 'channels').updateRow(row); });
}

module.exports = { upsertUpload, upsertDaily, updateChannel, clearUploadIndex, withRetry };
