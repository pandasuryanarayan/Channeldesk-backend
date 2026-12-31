'use strict';
const ds = require('../ds');
const { updateChannel, upsertUpload, upsertDaily } = require('../store');
const { googleAccessToken, gfetch } = require('./google');

const API = 'https://www.googleapis.com/youtube/v3';
const ANALYTICS = 'https://youtubeanalytics.googleapis.com/v2/reports';

function isoDaysAgo(n) {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
}

async function upsertVideo(req, channel, vid) {
  const s = vid.snippet || {};
  const st = vid.statistics || {};
  await upsertUpload(req, channel, {
    title: s.title || 'Untitled',
    description: s.description || null,
    format: 'video',
    status: 'published',
    publish_at: ds.fmtDT(s.publishedAt ? new Date(s.publishedAt) : null),
    video_url: 'https://youtu.be/' + vid.id,
    thumbnail_url: (s.thumbnails && (s.thumbnails.medium || s.thumbnails.default) &&
      (s.thumbnails.medium || s.thumbnails.default).url) || null,
    external_id: vid.id,
    views: Number(st.viewCount || 0),
    likes: Number(st.likeCount || 0),
    comments: Number(st.commentCount || 0),
    source: 'api'
  });
}

async function setWatchTime(req, channel, videoId, seconds) {
  const rows = await ds.select(req,
    "SELECT ROWID FROM uploads WHERE channel_id = " + Number(channel.id) +
    " AND external_id = '" + ds.esc(videoId) + "' LIMIT 1");
  if (!rows.length) return;
  await ds.table(req, 'uploads').updateRow({ ROWID: Number(rows[0].ROWID), watch_time_seconds: seconds });
}

async function syncYouTubeAnalytics(req, channel, token) {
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
      await setWatchTime(req, channel, videoId, Math.round(minutes * 60));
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
      await upsertDaily(req, channel.id, row[0], {
        views: Number(row[1] || 0),
        watch_time_seconds: Math.round(Number(row[2] || 0) * 60)
      });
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
      await upsertDaily(req, channel.id, row[0], { revenue_cents: Math.round(Number(row[1] || 0) * 100) });
    }
  } catch (e) {
    if (e.status !== 403) console.warn('[youtube] revenue failed for channel ' + channel.id + ': ' + e.message);
  }
}

async function syncYouTube(req, channel) {
  const token = await googleAccessToken(req, channel);

  const ch = await gfetch(`${API}/channels?part=snippet,statistics,contentDetails&mine=true`, token);
  const item = ch.items && ch.items[0];
  if (!item) throw new Error('No YouTube channel on this Google account');
  const uploadsPlaylist = item.contentDetails.relatedPlaylists.uploads;

  await updateChannel(req, channel.id, {
    name: item.snippet.title,
    handle: item.snippet.customUrl || '',
    followers: Number(item.statistics.subscriberCount || 0),
    avatar: (item.snippet.thumbnails && item.snippet.thumbnails.default && item.snippet.thumbnails.default.url) || null
  });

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
    for (const vid of (v.items || [])) await upsertVideo(req, channel, vid);
  }

  await syncYouTubeAnalytics(req, channel, token);
  return { videos: ids.length };
}

module.exports = { syncYouTube };
