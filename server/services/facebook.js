'use strict';
const ds = require('../ds');
const { updateChannel, upsertUpload, upsertDaily } = require('../store');
const { decrypt } = require('../lib/crypto');
const { pool } = require('../lib/pool');

const G = 'https://graph.facebook.com/v21.0';

async function jget(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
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

async function syncFacebook(req, channel, onQuick) {
  const token = decrypt(channel.access_token); // Page access token
  if (!token) throw new Error('Facebook channel ' + channel.id + ' has no access token');
  const pageId = channel.platform_id;

  const page = await jget(`${G}/${pageId}?fields=id,name,about,category,website,phone,emails,cover,picture,link,followers_count,fan_count&access_token=${token}`);
  await updateChannel(req, channel.id, {
    name: page.name, handle: page.link ? page.link.replace(/^https?:\/\//, '') : '',
    followers: Number(page.followers_count || page.fan_count || 0),
    description: page.about ? String(page.about).slice(0, 250) : null,
    category: page.category || null,
    website: page.website || null,
    phone: page.phone || null,
    email: (page.emails && page.emails[0]) || null,
    banner: (page.cover && page.cover.source) || null,
    // a stable URL that redirects to a fresh signed image (the CDN link expires)
    avatar_url: 'https://graph.facebook.com/' + pageId + '/picture?type=normal'
  });

  // Engagement counts (likes / comments) need pages_read_user_content; if the token
  // lacks it Facebook rejects the whole call, so fall back to the plain fields.
  let posts;
  try {
    posts = await jget(
      `${G}/${pageId}/posts?fields=id,message,created_time,permalink_url,full_picture,shares,` +
      `likes.summary(true).limit(0),comments.summary(true).limit(0)&limit=50&access_token=${token}`);
  } catch (e) {
    console.warn('[facebook] engagement fields unavailable for channel ' + channel.id + ': ' + e.message.slice(0, 120));
    posts = await jget(
      `${G}/${pageId}/posts?fields=id,message,created_time,permalink_url,full_picture,shares&limit=50&access_token=${token}`);
  }

  const list = posts.data || [];

  // The /posts list omits full_picture for some posts (videos, photo posts), so
  // fetch the missing ones individually — otherwise they show no image.
  const missingPic = list.filter(function (p) { return !p.full_picture; }).slice(0, 30);
  if (missingPic.length) {
    await pool(missingPic, 4, async function (p) {
      try {
        const d = await jget(`${G}/${p.id}?fields=full_picture,attachments{media,type,url}&access_token=${token}`);
        if (d.full_picture) { p.full_picture = d.full_picture; return; }
        const att = d.attachments && d.attachments.data && d.attachments.data[0];
        const src = att && att.media && att.media.image && att.media.image.src;
        if (src) p.full_picture = src;
      } catch (e) { /* no picture for this post */ }
    });
  }

  // per-post insights for the newest 25 posts — fetched in parallel (bounded)
  const extra = await pool(list.slice(0, 25), 5, async function (p) {
    const out = { views: 0, clicks: 0, reactions: null, likeTotal: 0 };
    try {
      const pi = await jget(`${G}/${p.id}/insights?metric=post_media_view,post_reactions_like_total,post_video_views,post_clicks,post_reactions_by_type_total&access_token=${token}`);
      const vals = {};
      for (const m of (pi.data || [])) vals[m.name] = (m.values && m.values[0]) ? m.values[0].value : 0;
      out.views = Math.max(Number(vals.post_media_view || 0), Number(vals.post_video_views || 0));
      out.likeTotal = Number(vals.post_reactions_like_total || 0);
      out.clicks = Number(vals.post_clicks || 0);
      const rx = vals.post_reactions_by_type_total;
      if (rx && typeof rx === 'object') {
        out.reactions = Object.keys(rx).filter(function (k) { return Number(rx[k]) > 0; })
          .map(function (k) { return k + ' ' + rx[k]; }).join(' · ').slice(0, 190) || null;
      }
    } catch (e) { /* insights not available for this post */ }
    return out;
  });

  // write the posts in parallel
  await pool(list, 2, async function (p, i) {
    const ex = extra[i] || { views: 0, clicks: 0, reactions: null, likeTotal: 0 };
    let likes = p.likes && p.likes.summary ? p.likes.summary.total_count : 0;
    if (!likes && ex.likeTotal) likes = ex.likeTotal;
    const comments = p.comments && p.comments.summary ? p.comments.summary.total_count : 0;
    const shares = p.shares ? p.shares.count : 0;
    const title = (p.message || '').split('\n')[0].slice(0, 120) || 'Facebook post';
    await upsertUpload(req, channel, {
      title, description: p.message || null, format: 'post', status: 'published',
      publish_at: ds.fmtDT(p.created_time ? new Date(p.created_time) : null),
      video_url: p.permalink_url || null, external_id: p.id,
      thumb_url: p.full_picture || null,
      views: ex.views, likes, comments, shares, clicks: ex.clicks, reactions: ex.reactions, source: 'api'
    });
  });

  // quick phase done — posts are stored; insights/comments continue
  if (onQuick) { try { await onQuick(); } catch (e) { /* best effort */ } }

  // comment text on the newest 10 posts (needs pages_read_user_content)
  await pool(list.slice(0, 10), 2, async function (p) {
    try {
      const cm = await jget(`${G}/${p.id}/comments?fields=message,from,created_time,like_count&limit=25&access_token=${token}`);
      const comments = cm.data || [];
      if (!comments.length) return;
      const up = await ds.select(req, "SELECT ROWID FROM uploads WHERE channel_id = " + channel.id + " AND external_id = '" + ds.esc(p.id) + "' LIMIT 1");
      if (!up.length) return;
      const upId = String(up[0].ROWID);
      const old = await ds.select(req, 'SELECT ROWID FROM comments WHERE upload_id = ' + upId + ' LIMIT 300');
      if (old.length) await ds.table(req, 'comments').deleteRows(old.map(function (r) { return String(r.ROWID); }));
      await ds.table(req, 'comments').insertRows(comments.map(function (c) {
        return {
          upload_id: upId, channel_id: String(channel.id), comment_id: c.id,
          author: ((c.from && c.from.name) || 'Facebook user').slice(0, 120),
          text: String(c.message || '').slice(0, 250),
          likes: Number(c.like_count || 0), is_reply: 'false',
          published_at: ds.fmtDT(c.created_time ? new Date(c.created_time) : null)
        };
      }));
    } catch (e) { /* comment read not permitted or comments disabled */ }
  });

  // Page Insights — needs 100+ likes; a 400/403 here is expected on small Pages.
  try {
    const ins = await jget(
      `${G}/${pageId}/insights?metric=page_media_view,page_views_total,page_post_engagements,page_follows,page_video_views,page_daily_follows` +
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
        else if (m.name === 'page_video_views') rec.video_views = val;
        else if (m.name === 'page_daily_follows') rec.new_follows = val;
      }
    }
    for (const day of Object.keys(byDay)) await upsertDaily(req, channel.id, day, byDay[day]);
  } catch (e) {
    console.warn('[facebook] insights failed for channel ' + channel.id + ': ' + e.message);
  }

  return { posts: (posts.data || []).length };
}

module.exports = { syncFacebook };
