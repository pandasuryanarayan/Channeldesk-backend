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

  for (const p of (posts.data || [])) {
    const likes = p.likes && p.likes.summary ? p.likes.summary.total_count : 0;
    const comments = p.comments && p.comments.summary ? p.comments.summary.total_count : 0;
    const shares = p.shares ? p.shares.count : 0;
    const title = (p.message || '').split('\n')[0].slice(0, 120) || 'Facebook post';
    await upsertUpload(req, channel, {
      title, description: p.message || null, format: 'post', status: 'published',
      publish_at: ds.fmtDT(p.created_time ? new Date(p.created_time) : null),
      video_url: p.permalink_url || null, external_id: p.id,
      likes, comments, shares, source: 'api'
    });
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
    await upsertDaily(req, channel.id, day, {
      engagements: vals.page_post_engagements || 0,
      profile_views: vals.page_views_total || 0,
      followers: vals.page_follows || 0
    });
  } catch (e) {
    console.warn('[facebook] insights failed for channel ' + channel.id + ': ' + e.message);
  }

  return { posts: (posts.data || []).length };
}

module.exports = { syncFacebook };
