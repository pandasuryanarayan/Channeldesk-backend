'use strict';
const db = require('../db');
const { decrypt } = require('../lib/crypto');

const G = 'https://graph.facebook.com/v21.0';

async function jget(url) {
  const res = await fetch(url);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
  if (!res.ok) {
    const message = (json.error && json.error.message) || text.slice(0, 300);
    const err = new Error('Facebook API ' + res.status + ': ' + message);
    err.status = res.status;
    throw err;
  }
  return json;
}

async function syncFacebook(channel) {
  const token = decrypt(channel.access_token); // Page access token
  if (!token) throw new Error('Facebook channel ' + channel.id + ' has no access token');
  const pageId = channel.platform_id;

  const page = await jget(`${G}/${pageId}?fields=id,name,followers_count,fan_count,link&access_token=${token}`);
  await db.query(
    'update channels set name = $1, handle = $2, followers = $3 where id = $4',
    [page.name, page.link ? page.link.replace(/^https?:\/\//, '') : '', Number(page.followers_count || page.fan_count || 0), channel.id]);

  const posts = await jget(
    `${G}/${pageId}/posts?fields=id,message,created_time,permalink_url,shares,` +
    `likes.summary(true).limit(0),comments.summary(true).limit(0)&limit=50&access_token=${token}`);

  for (const p of (posts.data || [])) {
    const likes = p.likes && p.likes.summary ? p.likes.summary.total_count : 0;
    const comments = p.comments && p.comments.summary ? p.comments.summary.total_count : 0;
    const shares = p.shares ? p.shares.count : 0;
    const title = (p.message || '').split('\n')[0].slice(0, 120) || 'Facebook post';
    await db.query(
      `insert into uploads (user_id, channel_id, title, description, format, status, publish_at,
                            video_url, external_id, likes, comments, shares, source, updated_at)
       values ($1, $2, $3, $4, 'post', 'published', $5, $6, $7, $8, $9, $10, 'api', now())
       on conflict (channel_id, external_id) where external_id is not null
       do update set title = excluded.title, description = excluded.description, publish_at = excluded.publish_at,
                     likes = excluded.likes, comments = excluded.comments, shares = excluded.shares, updated_at = now()`,
      [channel.user_id, channel.id, title, p.message || null, p.created_time || null,
       p.permalink_url || null, p.id, likes, comments, shares]);
  }

  // Page Insights — needs 100+ likes; a 400/403 here is expected on small Pages.
  try {
    const ins = await jget(
      `${G}/${pageId}/insights?metric=page_post_engagements,page_views_total,page_follows,page_total_actions` +
      `&period=day&access_token=${token}`);
    const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const vals = {};
    for (const m of (ins.data || [])) {
      const v = (m.values && m.values[0]) ? m.values[0].value : 0;
      vals[m.name] = Number(v || 0);
    }
    await db.query(
      `insert into metrics_daily (channel_id, day, engagements, profile_views, followers)
       values ($1, $2, $3, $4, $5)
       on conflict (channel_id, day) do update set engagements = excluded.engagements,
         profile_views = excluded.profile_views, followers = excluded.followers`,
      [channel.id, day, vals.page_post_engagements || 0, vals.page_views_total || 0, vals.page_follows || 0]);
  } catch (e) {
    console.warn('[facebook] insights failed for channel ' + channel.id + ': ' + e.message);
  }

  return { posts: (posts.data || []).length };
}

module.exports = { syncFacebook };
