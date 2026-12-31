'use strict';
const db = require('../db');
const { decrypt } = require('../lib/crypto');

const G = 'https://graph.instagram.com';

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
    const v = (m.values && m.values[0]) ? m.values[0].value : m.total_value;
    out[m.name] = typeof v === 'number' ? v : 0;
  }
  return out;
}

async function syncInstagram(channel) {
  const token = decrypt(channel.access_token);
  if (!token) throw new Error('Instagram channel ' + channel.id + ' has no access token');

  const me = await jget(`${G}/me?fields=id,username,name,profile_picture_url,followers_count,media_count&access_token=${token}`);
  const igId = me.id || me.user_id;

  await db.query(
    'update channels set name = $1, handle = $2, followers = $3, avatar = $4 where id = $5',
    [me.name || me.username, '@' + me.username, Number(me.followers_count || 0), me.profile_picture_url || null, channel.id]);

  const media = await jget(
    `${G}/${igId}/media?fields=id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count` +
    `&limit=50&access_token=${token}`);

  for (const m of (media.data || [])) {
    let ins = {};
    try {
      ins = insightMap(await jget(`${G}/${m.id}/insights?metric=views,reach,saved,shares&access_token=${token}`));
    } catch (e) {
      // Some media types do not return every metric — the upload is still logged.
    }
    const isReel = (m.media_product_type || '').toUpperCase() === 'REELS';
    const title = (m.caption || '').split('\n')[0].slice(0, 120) || 'Instagram ' + (isReel ? 'reel' : 'post');
    await db.query(
      `insert into uploads (user_id, channel_id, title, description, format, status, publish_at,
                            video_url, external_id, views, likes, comments, saves, shares, source, updated_at)
       values ($1, $2, $3, $4, $5, 'published', $6, $7, $8, $9, $10, $11, $12, $13, 'api', now())
       on conflict (channel_id, external_id) where external_id is not null
       do update set title = excluded.title, description = excluded.description, publish_at = excluded.publish_at,
                     views = excluded.views, likes = excluded.likes, comments = excluded.comments,
                     saves = excluded.saves, shares = excluded.shares, updated_at = now()`,
      [channel.user_id, channel.id, title, m.caption || null, isReel ? 'reel' : 'post',
       m.timestamp || null, m.permalink || null, m.id,
       Number(ins.views || 0), Number(m.like_count || 0), Number(m.comments_count || 0),
       Number(ins.saved || 0), Number(ins.shares || 0)]);
  }

  // Account insights for yesterday
  try {
    const acc = insightMap(await jget(
      `${G}/${igId}/insights?metric=reach,profile_views,accounts_engaged&period=day&metric_type=total_value&access_token=${token}`));
    const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    await db.query(
      `insert into metrics_daily (channel_id, day, reach, profile_views, engagements, followers)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (channel_id, day) do update set reach = excluded.reach, profile_views = excluded.profile_views,
         engagements = excluded.engagements, followers = excluded.followers`,
      [channel.id, day, Number(acc.reach || 0), Number(acc.profile_views || 0), Number(acc.accounts_engaged || 0),
       Number(me.followers_count || 0)]);
  } catch (e) {
    console.warn('[instagram] account insights failed for channel ' + channel.id + ': ' + e.message);
  }

  return { media: (media.data || []).length };
}

module.exports = { syncInstagram };
