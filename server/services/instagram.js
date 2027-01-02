'use strict';
const ds = require('../ds');
const { updateChannel, upsertUpload, upsertDaily } = require('../store');
const { decrypt, encrypt } = require('../lib/crypto');
const { pool } = require('../lib/pool');

// Unified login (Facebook Login for Business + Instagram configuration) exposes the
// Instagram professional account through the Facebook Graph API.
// The Instagram Login flow (no Facebook Page) serves the same IG User API from
// graph.instagram.com with an Instagram User token; the Facebook Login flow uses
// graph.facebook.com. syncInstagram picks the base for its channel.
const FB = 'https://graph.facebook.com/v21.0';
const IGLOGIN = 'https://graph.instagram.com/v21.0';

async function jget(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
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
    if (m.values && m.values[0]) v = m.values[0].value;                                            // period=day series
    else if (m.total_value && typeof m.total_value.value === 'number') v = m.total_value.value;    // metric_type=total_value
    out[m.name] = typeof v === 'number' ? v : 0;
  }
  return out;
}

async function replaceBreakdown(req, channel, kind, rows) {
  const old = await ds.select(req,
    'SELECT ROWID FROM metrics_breakdown WHERE channel_id = ' + channel.id +
    " AND kind = '" + kind + "' LIMIT 300");
  for (const r of old) await ds.table(req, 'metrics_breakdown').deleteRow(String(r.ROWID));
  for (const row of rows) {
    await ds.table(req, 'metrics_breakdown').insertRow({
      channel_id: String(channel.id), kind, label: String(row.label).slice(0, 120),
      views: Math.round(Number(row.value || 0)), watch_time_seconds: 0,
      updated_at: ds.fmtDT(new Date())
    });
  }
}

async function syncInstagram(req, channel, onQuick) {
  let token = decrypt(channel.access_token);
  if (!token) throw new Error('Instagram channel ' + channel.id + ' has no access token');
  const igId = channel.platform_id;
  const igLogin = channel.auth_type === 'instagram_login';
  const G = igLogin ? IGLOGIN : FB;

  // Instagram Login tokens last 60 days and can be refreshed once they are 24h
  // old — refresh on every sync so the connection never expires.
  if (igLogin) {
    try {
      const r = await jget('https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token' +
        '&access_token=' + encodeURIComponent(token));
      if (r.access_token && r.access_token !== token) {
        token = r.access_token;
        await updateChannel(req, channel.id, { access_token: encrypt(token) });
      }
    } catch (e) {
      console.warn('[instagram] token refresh skipped for channel ' + channel.id + ': ' + e.message.slice(0, 120));
    }
  }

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

  const list = media.data || [];

  // 1) per-post insights — fetched in parallel (bounded), one failure never stops the rest
  const insights = await pool(list, 5, async function (m) {
    const isReel = (m.media_product_type || '').toUpperCase() === 'REELS';
    let out = {};
    try {
      out = insightMap(await jget(
        `${G}/${m.id}/insights?metric=views,reach,saved,shares,total_interactions,likes,comments&access_token=${token}`));
    } catch (e) {
      try {
        out = insightMap(await jget(`${G}/${m.id}/insights?metric=views,reach,saved,shares&access_token=${token}`));
      } catch (e2) { /* this media type has no insights */ }
    }
    if (isReel) {
      try {
        const r = insightMap(await jget(
          `${G}/${m.id}/insights?metric=ig_reels_avg_watch_time,ig_reels_video_view_total_time,reels_skip_rate` +
          `&access_token=${token}`));
        out.avg_watch_ms = r.ig_reels_avg_watch_time || 0;
        out.total_time_ms = r.ig_reels_video_view_total_time || 0;
        out.skip_rate = r.reels_skip_rate || 0;
      } catch (e) { /* no reel metrics for this media */ }
    }
    return out;
  });

  // 2) write the uploads in parallel
  await pool(list, 2, async function (m, i) {
    const ins = insights[i] || {};
    const isReel = (m.media_product_type || '').toUpperCase() === 'REELS';
    const title = (m.caption || '').split('\n')[0].slice(0, 120) || 'Instagram ' + (isReel ? 'reel' : 'post');
    await upsertUpload(req, channel, {
      title, description: m.caption || null, format: isReel ? 'reel' : 'post', status: 'published',
      publish_at: ds.fmtDT(m.timestamp ? new Date(m.timestamp) : null),
      video_url: m.permalink || null, external_id: m.id,
      // Instagram CDN links are longer than the 255-char varchar column — keep the full
      // URL in the text column thumb_url.
      thumb_url: m.thumbnail_url || (m.media_type === 'IMAGE' ? m.media_url : null) || null,
      views: Number(ins.views || 0), reach: Number(ins.reach || 0),
      saves: Number(ins.saved || 0), shares: Number(ins.shares || 0),
      total_interactions: Number(ins.total_interactions || 0),
      likes: Number(ins.likes || m.like_count || 0),
      comments: Number(ins.comments || m.comments_count || 0),
      avg_view_duration_seconds: ins.avg_watch_ms ? Math.round(ins.avg_watch_ms / 1000) : 0,
      watch_time_seconds: ins.total_time_ms ? Math.round(ins.total_time_ms / 1000) : 0,
      skip_rate: Number(ins.skip_rate || 0),
      source: 'api'
    });
  });

  // quick phase done — uploads are stored; the insights/comments pass continues
  if (onQuick) { try { await onQuick(); } catch (e) { /* best effort */ } }

  // 3) comment text on the newest 10 posts
  await pool(list.slice(0, 10), 2, async function (m) {
    try {
      const cm = await jget(`${G}/${m.id}/comments?fields=text,timestamp,username,like_count&limit=25&access_token=${token}`);
      const comments = cm.data || [];
      if (!comments.length) return;
      const up = await ds.select(req,
        "SELECT ROWID FROM uploads WHERE channel_id = " + channel.id +
        " AND external_id = '" + ds.esc(m.id) + "' LIMIT 1");
      if (!up.length) return;
      const upId = String(up[0].ROWID);
      const old = await ds.select(req, 'SELECT ROWID FROM comments WHERE upload_id = ' + upId + ' LIMIT 300');
      if (old.length) await ds.table(req, 'comments').deleteRows(old.map(function (r) { return String(r.ROWID); }));
      if (comments.length) {
        await ds.table(req, 'comments').insertRows(comments.map(function (c) {
          return {
            upload_id: upId, channel_id: String(channel.id), comment_id: c.id,
            author: String(c.username || 'Instagram user').slice(0, 120),
            text: String(c.text || '').slice(0, 250),
            likes: Number(c.like_count || 0), is_reply: 'false',
            published_at: ds.fmtDT(c.timestamp ? new Date(c.timestamp) : null)
          };
        }));
      }
    } catch (e) { /* comments not readable for this media */ }
  });

  // ---- account insights: Instagram returns 30-day totals (metric_type=total_value),
  // so keep one snapshot row per channel and replace it on every sync.
  let snapshot = null;
  try {
    const since = Math.floor(Date.now() / 1000) - 30 * 86400;
    const until = Math.floor(Date.now() / 1000);
    let acc;
    try {
      acc = insightMap(await jget(
        `${G}/${igId}/insights?metric=views,reach,profile_views,accounts_engaged,total_interactions,likes,comments,saves,shares,follows_and_unfollows` +
        `&period=day&metric_type=total_value&since=${since}&until=${until}&access_token=${token}`));
    } catch (e) {
      acc = insightMap(await jget(
        `${G}/${igId}/insights?metric=views,reach,profile_views,accounts_engaged` +
        `&period=day&metric_type=total_value&since=${since}&until=${until}&access_token=${token}`));
    }
    snapshot = {
      views: Number(acc.views || 0), reach: Number(acc.reach || 0),
      profile_views: Number(acc.profile_views || 0), engagements: Number(acc.accounts_engaged || 0),
      total_interactions: Number(acc.total_interactions || 0),
      likes: Number(acc.likes || 0), comments: Number(acc.comments || 0),
      saves: Number(acc.saves || 0), shares: Number(acc.shares || 0),
      follows_gained: Number(acc.follows_and_unfollows || 0),
      followers: Number(me.followers_count || 0)
    };
  } catch (e) {
    console.warn('[instagram] account insights failed for channel ' + channel.id + ': ' + e.message);
  }

  // best hour for followers being online (24 hourly values)
  try {
    const o = await jget(`${G}/${igId}/insights?metric=online_followers&period=lifetime&access_token=${token}`);
    const vals = (o.data && o.data[0] && o.data[0].values) || [];
    const max = vals.reduce(function (a, v) { return Math.max(a, Number(v.value || 0)); }, 0);
    if (snapshot) snapshot.online_followers = max;
  } catch (e) { /* not available */ }

  if (snapshot) {
    const old = await ds.select(req, 'SELECT ROWID FROM metrics_daily WHERE channel_id = ' + channel.id + ' LIMIT 300');
    for (const r0 of old) await ds.table(req, 'metrics_daily').deleteRow(String(r0.ROWID));
    const day = new Date().toISOString().slice(0, 10);
    await upsertDaily(req, channel.id, day, snapshot);
  }

  // ---- audience demographics (needs 100+ followers; empty otherwise)
  const DEMO = [['ig_country', 'country'], ['ig_city', 'city'], ['ig_age', 'age'], ['ig_gender', 'gender']];
  for (const [kind, dim] of DEMO) {
    try {
      const d = await jget(
        `${G}/${igId}/insights?metric=follower_demographics&period=lifetime&metric_type=total_value` +
        `&breakdown=${dim}&access_token=${token}`);
      const tv = d.data && d.data[0] && d.data[0].total_value;
      const res = (tv && tv.breakdowns && tv.breakdowns[0] && tv.breakdowns[0].results) || [];
      const rows = res.map(function (x) { return { label: (x.dimension_values || []).join(' · '), value: x.value }; });
      if (rows.length) await replaceBreakdown(req, channel, kind, rows);
    } catch (e) { /* demographics need 100+ followers */ }
  }

  return { media: (media.data || []).length };
}

module.exports = { syncInstagram };
