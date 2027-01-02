'use strict';
const ds = require('./ds');
const store = require('./store');
const { syncYouTube } = require('./services/youtube');
const { syncInstagram } = require('./services/instagram');
const { syncFacebook } = require('./services/facebook');

// Raw Data Store row -> plain channel object the services use.
function toChannel(r) {
  return {
    id: r.ROWID, user_id: r.user_id, platform: r.platform, platform_id: r.platform_id,
    name: r.name, handle: r.handle, followers: Number(r.followers || 0),
    access_token: r.access_token, refresh_token: r.refresh_token,
    auth_type: r.auth_type || null,
    token_expires_at: ds.parseDT(r.token_expires_at)
  };
}

async function syncChannel(req, rawRow) {
  const channel = toChannel(rawRow);
  store.clearUploadIndex(channel.id);
  // Called by the service as soon as the uploads/posts are stored — the page then
  // already shows fresh data while the analytics pass finishes.
  const markQuick = async function () {
    try {
      await ds.table(req, 'channels').updateRow({
        ROWID: String(channel.id), last_synced_at: ds.fmtDT(new Date())
      });
    } catch (e) { /* best effort */ }
  };
  try {
    if (channel.platform === 'youtube') await syncYouTube(req, channel, markQuick);
    else if (channel.platform === 'instagram') await syncInstagram(req, channel, markQuick);
    else if (channel.platform === 'facebook') await syncFacebook(req, channel, markQuick);
    await ds.table(req, 'channels').updateRow({ ROWID: String(channel.id), last_synced_at: ds.fmtDT(new Date()) });
    return { id: channel.id, platform: channel.platform, ok: true };
  } catch (e) {
    console.error('[sync] channel ' + channel.id + ' (' + channel.platform + ') failed: ' + e.message);
    return { id: channel.id, platform: channel.platform, ok: false, error: e.message };
  } finally {
    store.clearUploadIndex(channel.id);
  }
}

async function syncUser(req, userId) {
  const rows = await ds.select(req, 'SELECT * FROM channels WHERE user_id = ' + userId + ' LIMIT 100');
  const results = [];
  for (const r of rows) results.push(await syncChannel(req, r));
  return results;
}

module.exports = { syncChannel, syncUser, toChannel };
