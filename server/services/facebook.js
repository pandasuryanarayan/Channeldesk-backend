'use strict';
const ds = require('../ds');
const { updateChannel, upsertUpload, upsertDaily } = require('../store');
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

async function syncFacebook(req, channel) {
  const token = decrypt(channel.access_token); // Page access token
  if (!token) throw new Error('Facebook channel ' + channel.id + ' has no access token');
  const pageId = channel.platform_id;

  const page = await jget(`${G}/${pageId}?fields=id,name,followers_count,fan_count,link&access_token=${token}`);
  await updateChannel(req, channel.id, {
    name: page.name, handle: page.link ? page.link.replace(/^https?:\/\//, '') : '',
    followers: Number(page.followers_count || page.fan_count || 0)
  });

  // Engagement counts (likes / comments) need pages_read_user_content; if the token
  // lacks it Facebook rejects the whole call, so fall back to the plain fields.
  let posts;
  try {
    posts = await jget(
      `${G}/${pageId}/posts?fields=id,message,created_time,permalink_url,shares,` +
      `likes.summary(true).limit(0),comments.summary(true).limit(0)&limit=50&access_token=${token}`);
  } catch (e) {
    console.warn('[facebook] engagement fields unavailable for channel ' + channel.id + ': ' + e.message.slice(0, 120));
    posts = await jget(
      `${G}/${pageId}/posts?fields=id,message,created_time,permalink_url,shares&limit=50&access_token=${token}`);
  }

  let idx = 0;
  for (const p of (posts.data || [])) {
    let likes = p.likes && p.likes.summary ? p.likes.summary.total_count : 0;
    const comments = p.comments && p.comments.summary ? p.comments.summary.total_count : 0;
    const shares = p.shares ? p.shares.count : 0;
    let views = 0;

    // per-post insights (newest 25 posts): media views + like reactions
    if (idx++ < 25) {
      try {
        const pi = await jget(`${G}/${p.id}/insights?metric=post_media_view,post_reactions_like_total,post_video_views&access_token=${token}`);
        const vals = {};
        for (const m of (pi.data || [])) vals[m.name] = (m.values && m.values[0]) ? Number(m.values[0].value || 0) : 0;
        views = Math.max(vals.post_media_view || 0, vals.post_video_views || 0);
        if (!likes && vals.post_reactions_like_total) likes = vals.post_reactions_like_total;
      } catch (e) { /* insights not available for this post */ }
    }

    const title = (p.message || '').split('\n')[0].slice(0, 120) || 'Facebook post';
    await upsertUpload(req, channel, {
      title, description: p.message || null, format: 'post', status: 'published',
      publish_at: ds.fmtDT(p.created_time ? new Date(p.created_time) : null),
      video_url: p.permalink_url || null, external_id: p.id,
      views, likes, comments, shares, source: 'api'
    });
  }

  // Page Insights — needs 100+ likes; a 400/403 here is expected on small Pages.
  try {
    const ins = await jget(
      `${G}/${pageId}/insights?metric=page_media_view,page_views_total,page_post_engagements,page_follows` +
      `&period=day&access_token=${token}`);
    // every metric comes back as a series of days — store one row per day
    const byDay = {};
    for (const m of (ins.data || [])) {
      for (const v of (m.values || [])) {
        const day = String(v.end_time || '').slice(0, 10);
        if (!day) continue;
        const rec = byDay[day] || (byDay[day] = {});
        const val = typeof v.value === 'number' ? v.value : 0;
        if (m.name === 'page_media_view') rec.views = val;
        else if (m.name === 'page_views_total') rec.profile_views = val;
        else if (m.name === 'page_post_engagements') rec.engagements = val;
        else if (m.name === 'page_follows') rec.followers = val;
      }
    }
    for (const day of Object.keys(byDay)) await upsertDaily(req, channel.id, day, byDay[day]);
  } catch (e) {
    console.warn('[facebook] insights failed for channel ' + channel.id + ': ' + e.message);
  }

  return { posts: (posts.data || []).length };
}

module.exports = { syncFacebook };
