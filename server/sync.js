'use strict';
const db = require('./db');
const { syncYouTube } = require('./services/youtube');
const { syncInstagram } = require('./services/instagram');
const { syncFacebook } = require('./services/facebook');

async function syncChannel(channel) {
  try {
    if (channel.platform === 'youtube') await syncYouTube(channel);
    else if (channel.platform === 'instagram') await syncInstagram(channel);
    else if (channel.platform === 'facebook') await syncFacebook(channel);
    await db.query('update channels set last_synced_at = now() where id = $1', [channel.id]);
    return { id: channel.id, platform: channel.platform, ok: true };
  } catch (e) {
    console.error('[sync] channel ' + channel.id + ' (' + channel.platform + ') failed: ' + e.message);
    return { id: channel.id, platform: channel.platform, ok: false, error: e.message };
  }
}

async function syncUser(userId) {
  const { rows } = await db.query('select * from channels where user_id = $1', [userId]);
  const results = [];
  for (const ch of rows) results.push(await syncChannel(ch));
  return results;
}

async function syncAll() {
  const { rows } = await db.query('select distinct user_id from channels');
  for (const r of rows) await syncUser(r.user_id);
}

module.exports = { syncChannel, syncUser, syncAll };
