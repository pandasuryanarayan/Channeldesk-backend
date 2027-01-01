'use strict';
const ds = require('../ds');
const { updateChannel, upsertUpload, upsertDaily } = require('../store');
const { decrypt } = require('../lib/crypto');

// Unified login (Facebook Login for Business + Instagram configuration) exposes the
// Instagram professional account through the Facebook Graph API.
const G = 'https://graph.facebook.com/v21.0';

async function jget(url) {
  const res = await fetch(url);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
  if (!res.ok) {
    const message = (json.error && json.error.message) || text.slice(0, 300);
    const err = new Error('Instagram API ' + res.status + ': ' + message);
    err.status = res.status;
    throw err;
  }
  return json;
}

function insightMap(payload) {
  const out = {};
  for (const m of (payload.data || [])) {
    let v = 0;
    if (m.values && m.values[0]) v = m.values[0].value;                      // period=day series
    else if (m.total_value && typeof m.total_value.value === 'number') v = m.total_value.value; // metric_type=total_value
    out[m.name] = typeof v === 'number' ? v : 0;
  }
  return out;
}

async function syncInstagram(req, channel) {
  const token = decrypt(channel.access_token);
  if (!token) throw new Error('Instagram channel ' + channel.id + ' has no access token');
  const igId = channel.platform_id;

  const me = await jget(
    `${G}/${igId}?fields=username,name,profile_picture_url,followers_count,media_count,biography,website` +
    `&access_token=${token}`);

  await updateChannel(req, channel.id, {
    name: me.name || me.username, handle: '@' + me.username,
    followers: Number(me.followers_count || 0), avatar_url: me.profile_picture_url || null,
    description: me.biography || null, website: me.website || null,
    video_count: Number(me.media_count || 0)
  });

  const media = await jget(
    `${G}/${igId}/media?fields=id,caption,media_type,media_product_type,permalink,timestamp,` +
    `like_count,comments_count,thumbnail_url,media_url&limit=50&access_token=${token}`);

  for (const m of (media.data || [])) {
    let ins = {};
    try {
      ins = insightMap(await jget(`${G}/${m.id}/insights?metric=views,reach,saved,shares&access_token=${token}`));
    } catch (e) {
      try {
        ins = insightMap(await jget(`${G}/${m.id}/insights?metric=impressions,reach,saved,shares&access_token=${token}`));
      } catch (e2) { /* this media type has no insights */ }
    }
    const isReel = (m.media_product_type || '').toUpperCase() === 'REELS';
    const title = (m.caption || '').split('\n')[0].slice(0, 120) || 'Instagram ' + (isReel ? 'reel' : 'post');
    await upsertUpload(req, channel, {
      title, description: m.caption || null, format: isReel ? 'reel' : 'post', status: 'published',
      publish_at: ds.fmtDT(m.timestamp ? new Date(m.timestamp) : null),
      video_url: m.permalink || null, external_id: m.id,
      // Instagram CDN links are longer than the 255-char varchar column — keep the full
      // URL in the text column thumb_url.
      thumb_url: m.thumbnail_url || (m.media_type === 'IMAGE' ? m.media_url : null) || null,
      views: Number(ins.views || ins.impressions || 0),
      likes: Number(m.like_count || 0), comments: Number(m.comments_count || 0),
      saves: Number(ins.saved || 0), shares: Number(ins.shares || 0),
      source: 'api'
    });
  }

  // Account insights: Instagram only returns 30-day totals (metric_type=total_value),
  // so keep one snapshot row per channel and replace it on every sync.
  try {
    const since = Math.floor(Date.now() / 1000) - 30 * 86400;
    const until = Math.floor(Date.now() / 1000);
    const acc = insightMap(await jget(
      `${G}/${igId}/insights?metric=views,reach,profile_views,accounts_engaged&period=day&metric_type=total_value` +
      `&since=${since}&until=${until}&access_token=${token}`));
    const old = await ds.select(req, 'SELECT ROWID FROM metrics_daily WHERE channel_id = ' + channel.id + ' LIMIT 300');
    for (const r0 of old) await ds.table(req, 'metrics_daily').deleteRow(String(r0.ROWID));
    const day = new Date().toISOString().slice(0, 10);
    await upsertDaily(req, channel.id, day, {
      views: Number(acc.views || 0), reach: Number(acc.reach || 0), profile_views: Number(acc.profile_views || 0),
      engagements: Number(acc.accounts_engaged || 0), followers: Number(me.followers_count || 0)
    });
  } catch (e) {
    console.warn('[instagram] account insights failed for channel ' + channel.id + ': ' + e.message);
  }

  return { media: (media.data || []).length };
}

module.exports = { syncInstagram };
