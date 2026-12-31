'use strict';
const db = require('../db');
const { googleAccessToken, gfetch } = require('./google');

const API = 'https://www.googleapis.com/youtube/v3';
const ANALYTICS = 'https://youtubeanalytics.googleapis.com/v2/reports';

function isoDaysAgo(n) {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
}

async function upsertVideo(channel, vid) {
  const s = vid.snippet || {};
  const st = vid.statistics || {};
  await db.query(
    `insert into uploads (user_id, channel_id, title, description, format, status, publish_at,
                          video_url, thumbnail_url, external_id, views, likes, comments, source, updated_at)
     values ($1, $2, $3, $4, 'video', 'published', $5, $6, $7, $8, $9, $10, $11, 'api', now())
     on conflict (channel_id, external_id) where external_id is not null
     do update set title = excluded.title, description = excluded.description,
                   publish_at = excluded.publish_at, thumbnail_url = excluded.thumbnail_url,
                   views = excluded.views, likes = excluded.likes, comments = excluded.comments,
                   updated_at = now()`,
    [
      channel.user_id, channel.id, s.title || 'Untitled', s.description || null, s.publishedAt || null,
      'https://youtu.be/' + vid.id,
      (s.thumbnails && (s.thumbnails.medium || s.thumbnails.default) && (s.thumbnails.medium || s.thumbnails.default).url) || null,
      vid.id,
      Number(st.viewCount || 0), Number(st.likeCount || 0), Number(st.commentCount || 0)
    ]
  );
}

async function syncYouTubeAnalytics(channel, token) {
  const start = isoDaysAgo(30);
  const end = isoDaysAgo(2); // Analytics data lags a couple of days

  // Per video: watch time
  try {
    const r = await gfetch(
      `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
      '&metrics=views,estimatedMinutesWatched&dimensions=video&maxResults=50&sort=-views', token);
    for (const row of (r.rows || [])) {
      const videoId = row[0];
      const minutes = Number(row[2] || 0);
      await db.query(
        'update uploads set watch_time_seconds = $1 where channel_id = $2 and external_id = $3',
        [Math.round(minutes * 60), channel.id, videoId]);
    }
  } catch (e) {
    console.warn('[youtube] analytics per-video failed for channel ' + channel.id + ': ' + e.message);
  }

  // Daily channel totals
  try {
    const r = await gfetch(
      `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
      '&metrics=views,estimatedMinutesWatched&dimensions=day', token);
    for (const row of (r.rows || [])) {
      await db.query(
        `insert into metrics_daily (channel_id, day, views, watch_time_seconds)
         values ($1, $2, $3, $4)
         on conflict (channel_id, day) do update set views = excluded.views, watch_time_seconds = excluded.watch_time_seconds`,
        [channel.id, row[0], Number(row[1] || 0), Math.round(Number(row[2] || 0) * 60)]);
    }
  } catch (e) {
    console.warn('[youtube] analytics daily failed for channel ' + channel.id + ': ' + e.message);
  }

  // Revenue — only for channels in the YouTube Partner Program and only with
  // the yt-analytics-monetary.readonly scope. A 403 here is normal.
  try {
    const r = await gfetch(
      `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
      '&metrics=estimatedRevenue&dimensions=day', token);
    for (const row of (r.rows || [])) {
      await db.query(
        'update metrics_daily set revenue_cents = $1 where channel_id = $2 and day = $3',
        [Math.round(Number(row[1] || 0) * 100), channel.id, row[0]]);
    }
  } catch (e) {
    if (e.status !== 403) console.warn('[youtube] revenue failed for channel ' + channel.id + ': ' + e.message);
  }
}

async function syncYouTube(channel) {
  const token = await googleAccessToken(channel);

  const ch = await gfetch(`${API}/channels?part=snippet,statistics,contentDetails&mine=true`, token);
  const item = ch.items && ch.items[0];
  if (!item) throw new Error('No YouTube channel on this Google account');
  const uploadsPlaylist = item.contentDetails.relatedPlaylists.uploads;

  await db.query(
    'update channels set name = $1, handle = $2, followers = $3, avatar = $4 where id = $5',
    [
      item.snippet.title,
      item.snippet.customUrl || '',
      Number(item.statistics.subscriberCount || 0),
      (item.snippet.thumbnails && item.snippet.thumbnails.default && item.snippet.thumbnails.default.url) || null,
      channel.id
    ]);

  // Walk the uploads playlist (newest first) — cap at 200 videos.
  const ids = [];
  let pageToken = '';
  do {
    const url = `${API}/playlistItems?part=contentDetails&playlistId=${uploadsPlaylist}&maxResults=50` +
      (pageToken ? '&pageToken=' + pageToken : '');
    const pl = await gfetch(url, token);
    (pl.items || []).forEach(function (it) { ids.push(it.contentDetails.videoId); });
    pageToken = pl.nextPageToken || '';
  } while (pageToken && ids.length < 200);

  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const v = await gfetch(`${API}/videos?part=snippet,statistics,contentDetails&id=${batch.join(',')}`, token);
    for (const vid of (v.items || [])) await upsertVideo(channel, vid);
  }

  await syncYouTubeAnalytics(channel, token);
  return { videos: ids.length };
}

module.exports = { syncYouTube };
