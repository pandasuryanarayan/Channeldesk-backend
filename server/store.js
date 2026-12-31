'use strict';
// Small helpers over the Data Store tables — the "upsert" Postgres gave us.
const ds = require('./ds');

async function upsertUpload(req, channel, f) {
  const rows = await ds.select(req,
    "SELECT ROWID FROM uploads WHERE channel_id = " + Number(channel.id) +
    " AND external_id = '" + ds.esc(f.external_id) + "' LIMIT 1");
  const row = Object.assign(
    { user_id: Number(channel.user_id), channel_id: Number(channel.id) },
    f, { updated_at: ds.fmtDT(new Date()) });
  if (rows.length) {
    row.ROWID = Number(rows[0].ROWID);
    return ds.table(req, 'uploads').updateRow(row);
  }
  row.created_at = ds.fmtDT(new Date());
  return ds.table(req, 'uploads').insertRow(row);
}

async function upsertDaily(req, channelId, day, f) {
  const rows = await ds.select(req,
    "SELECT ROWID FROM metrics_daily WHERE channel_id = " + Number(channelId) +
    " AND day = '" + ds.esc(day) + "' LIMIT 1");
  const row = Object.assign({ channel_id: Number(channelId), day }, f);
  if (rows.length) {
    row.ROWID = Number(rows[0].ROWID);
    return ds.table(req, 'metrics_daily').updateRow(row);
  }
  return ds.table(req, 'metrics_daily').insertRow(row);
}

function updateChannel(req, channelId, f) {
  return ds.table(req, 'channels').updateRow(Object.assign({ ROWID: Number(channelId) }, f));
}

module.exports = { upsertUpload, upsertDaily, updateChannel };
