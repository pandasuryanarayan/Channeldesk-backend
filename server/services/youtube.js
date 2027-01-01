'use strict';
const ds = require('../ds');
const { updateChannel, upsertUpload, upsertDaily, withRetry } = require('../store');
const { googleAccessToken, gfetch } = require('./google');
const { pool } = require('../lib/pool');

const API = 'https://www.googleapis.com/youtube/v3';
const ANALYTICS = 'https://youtubeanalytics.googleapis.com/v2/reports';

function isoDaysAgo(n) {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
}

const CATEGORY_NAMES = {
  '1': 'Film & Animation', '2': 'Autos & Vehicles', '10': 'Music', '15': 'Pets & Animals',
  '17': 'Sports', '18': 'Short Movies', '19': 'Travel & Events', '20': 'Gaming', '21': 'Videoblogging',
  '22': 'People & Blogs', '23': 'Comedy', '24': 'Entertainment', '25': 'News & Politics', '26': 'Howto & Style',
  '27': 'Education', '28': 'Science & Technology', '29': 'Nonprofits & Activism', '30': 'Movies',
  '31': 'Anime/Animation', '32': 'Action/Adventure', '33': 'Classics', '34': 'Comedy', '35': 'Documentary',
  '36': 'Drama', '37': 'Family', '38': 'Foreign', '39': 'Horror', '40': 'Sci-Fi', '41': 'Thriller',
  '42': 'Shorts', '43': 'Shows', '44': 'Trailers'
};

function currencyParam(cur) {
  return '&currency=' + encodeURIComponent((cur || 'USD').toUpperCase());
}

// The AdSense account's currency, read from its payment amount string
// ("¥1,235 JPY", "$1,234.57", "£87.65"). Returns null when AdSense is not
// linked or the scope is missing.
async function detectAdsenseCurrency(token) {
  try {
    const acc = await gfetch('https://adsense.googleapis.com/v2/accounts', token);
    const name = acc.accounts && acc.accounts[0] && acc.accounts[0].name;
    if (!name) return null;
    const pay = await gfetch('https://adsense.googleapis.com/v2/' + name + '/payments', token);
    const amount = (pay.payments || []).map(function (p) { return p.amount; }).filter(Boolean)[0];
    if (!amount) return null;
    const m = /([A-Z]{3})\s*$/.exec(amount);
    if (m) return m[1];
    const SYM = { '$': 'USD', '₹': 'INR', '£': 'GBP', '€': 'EUR', '¥': 'JPY', '₩': 'KRW', 'A$': 'AUD', 'C$': 'CAD' };
    for (const k of Object.keys(SYM)) if (String(amount).indexOf(k) === 0) return SYM[k];
    return null;
  } catch (e) {
    console.warn('[youtube] AdSense currency lookup failed: ' + e.message);
    return null;
  }
}

function isoDurationToSeconds(str) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(str || '');
  if (!m) return 0;
  return Math.round(Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0));
}

async function upsertVideo(req, channel, vid) {
  const s = vid.snippet || {};
  const st = vid.statistics || {};
  // YouTube status: a video scheduled for later is private with a publishAt;
  // a plain private video is a draft; everything else is published.
  const stt = vid.status || {};
  const when = stt.publishAt || s.publishedAt || null;
  let status = 'published';
  if (stt.publishAt && new Date(stt.publishAt).getTime() > Date.now()) status = 'scheduled';
  else if (stt.privacyStatus === 'private') status = 'draft';

  await upsertUpload(req, channel, {
    title: s.title || 'Untitled',
    description: s.description || null,
    format: 'video',
    status,
    publish_at: ds.fmtDT(when ? new Date(when) : null),
    video_url: 'https://youtu.be/' + vid.id,
    // Public videos: the stable i.ytimg.com URL (never expires). Scheduled/private ones
    // 404 there until they go live, so use the signed URL the API returns — the hourly
    // sync refreshes it.
    thumbnail_url: (vid.status && vid.status.privacyStatus === 'public')
      ? 'https://i.ytimg.com/vi/' + vid.id + '/mqdefault.jpg'
      : ((s.thumbnails && (s.thumbnails.medium || s.thumbnails.high || s.thumbnails.default) &&
          (s.thumbnails.medium || s.thumbnails.high || s.thumbnails.default).url) ||
         'https://i.ytimg.com/vi/' + vid.id + '/mqdefault.jpg'),
    external_id: vid.id,
    views: Number(st.viewCount || 0),
    likes: Number(st.likeCount || 0),
    comments: Number(st.commentCount || 0),
    duration_seconds: isoDurationToSeconds(vid.contentDetails && vid.contentDetails.duration),
    tags: (s.tags && s.tags.length ? s.tags.join(', ').slice(0, 250) : null),
    privacy_status: (vid.status && vid.status.privacyStatus) || null,
    category: CATEGORY_NAMES[String(s.categoryId || '')] || s.categoryId || null,
    source: 'api'
  });
}

async function updateVideoStats(req, channel, videoId, fields) {
  const rows = await ds.select(req,
    "SELECT ROWID FROM uploads WHERE channel_id = " + channel.id +
    " AND external_id = '" + ds.esc(videoId) + "' LIMIT 1");
  if (!rows.length) return;
  await ds.table(req, 'uploads').updateRow(Object.assign({ ROWID: String(rows[0].ROWID) }, fields));
}

// Replace one breakdown (traffic source, age/gender, country, device) for a channel.
async function replaceBreakdown(req, channel, kind, rows) {
  const old = await ds.select(req,
    "SELECT ROWID FROM metrics_breakdown WHERE channel_id = " + channel.id +
    " AND kind = '" + ds.esc(kind) + "' LIMIT 300");
  if (old.length) await withRetry(function () { return ds.table(req, 'metrics_breakdown').deleteRows(old.map(function (r) { return String(r.ROWID); })); });
  if (rows.length) {
    await withRetry(function () { return ds.table(req, 'metrics_breakdown').insertRows(rows.map(function (row) {
      return {
        channel_id: String(channel.id), kind, label: String(row.label == null ? '' : row.label).slice(0, 120),
        views: Math.round(Number(row.views || 0)),
        watch_time_seconds: Math.round(Number(row.seconds || 0)),
        updated_at: ds.fmtDT(new Date())
      };
    })); });
  }
}

async function syncYouTubeAnalytics(req, channel, token) {
  const start = isoDaysAgo(30);
  const end = isoDaysAgo(0); // Analytics data lags a couple of days

  // --- per video: views, watch time, avg view duration / percentage, likes, comments, shares
  try {
    let startIndex = 1;
    while (startIndex <= 151) {
      const r = await gfetch(
        `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
        '&metrics=views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares' +
        '&dimensions=video&maxResults=50&sort=-views&startIndex=' + startIndex, token);
      const rows = r.rows || [];
      for (const row of rows) {
        await updateVideoStats(req, channel, row[0], {
          views: Number(row[1] || 0),
          watch_time_seconds: Math.round(Number(row[2] || 0) * 60),
          avg_view_duration_seconds: Math.round(Number(row[3] || 0)),
          avg_view_percentage: Number(row[4] || 0),
          likes: Number(row[5] || 0),
          comments: Number(row[6] || 0),
          shares: Number(row[7] || 0)
        });
      }
      if (rows.length < 50) break;
      startIndex += 50;
    }
  } catch (e) {
    console.warn('[youtube] analytics per-video failed for channel ' + channel.id + ': ' + e.message);
  }

  // --- daily channel totals (core metrics)
  try {
    const r = await gfetch(
      `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
      '&metrics=views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares' +
      '&dimensions=day', token);
    for (const row of (r.rows || [])) {
      await upsertDaily(req, channel.id, row[0], {
        views: Number(row[1] || 0),
        watch_time_seconds: Math.round(Number(row[2] || 0) * 60),
        average_view_duration: Math.round(Number(row[3] || 0)),
        average_view_percentage: Number(row[4] || 0),
        likes: Number(row[5] || 0),
        comments: Number(row[6] || 0),
        shares: Number(row[7] || 0)
      });
    }
  } catch (e) {
    console.warn('[youtube] analytics daily failed for channel ' + channel.id + ': ' + e.message);
  }

  // --- daily subscriber / impression metrics (kept in a separate call so a
  // missing metric cannot wipe the core numbers)
  try {
    const r = await gfetch(
      `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
      '&metrics=subscribersGained,subscribersLost&dimensions=day', token);
    for (const row of (r.rows || [])) {
      await upsertDaily(req, channel.id, row[0], {
        subscribers_gained: Number(row[1] || 0),
        subscribers_lost: Number(row[2] || 0)
      });
    }
  } catch (e) {
    console.warn('[youtube] subscriber/impression metrics failed for channel ' + channel.id + ': ' + e.message);
  }

  // Revenue — only for channels in the YouTube Partner Program and only with
  // the yt-analytics-monetary.readonly scope. A 403 here is normal.
  try {
    const r = await gfetch(
      `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
      '&metrics=estimatedRevenue&dimensions=day' + currencyParam(channel.currency), token);
    for (const row of (r.rows || [])) {
      await upsertDaily(req, channel.id, row[0], { revenue_cents: Math.round(Number(row[1] || 0) * 100) });
    }
  } catch (e) {
    if (e.status !== 403) console.warn('[youtube] revenue failed for channel ' + channel.id + ': ' + e.message);
  }

  // --- per-video revenue (Partner Program only; 403 is normal otherwise)
  try {
    const r = await gfetch(
      `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
      '&metrics=estimatedRevenue&dimensions=video&sort=-estimatedRevenue&maxResults=50' + currencyParam(channel.currency), token);
    for (const row of (r.rows || [])) {
      await updateVideoStats(req, channel, row[0], { revenue_cents: Math.round(Number(row[1] || 0) * 100) });
    }
  } catch (e) {
    if (e.status !== 403) console.warn('[youtube] per-video revenue failed for channel ' + channel.id + ': ' + e.message);
  }

  // --- cards and end screens (daily)
  try {
    const r = await gfetch(
      `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
      '&metrics=cardImpressions,cardClicks,endScreenElementImpressions,endScreenElementClicks&dimensions=day', token);
    for (const row of (r.rows || [])) {
      await upsertDaily(req, channel.id, row[0], {
        card_impressions: Math.round(Number(row[1] || 0)), card_clicks: Math.round(Number(row[2] || 0)),
        end_screen_impressions: Math.round(Number(row[3] || 0)), end_screen_clicks: Math.round(Number(row[4] || 0))
      });
    }
  } catch (e) {
    console.warn('[youtube] card/end-screen metrics failed for channel ' + channel.id + ': ' + e.message);
  }

  // --- breakdowns for the 30-day window: traffic sources, age/gender, country, device
  const BREAKDOWNS = [
    ['traffic_source', 'insightTrafficSourceType'],
    ['age_gender', 'ageGender'],
    ['country', 'country'],
    ['device', 'deviceType']
  ];
  await pool(BREAKDOWNS, 4, async function (pair) {
    const kind = pair[0], dim = pair[1];
    try {
      const r = await gfetch(
        `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
        '&metrics=views,estimatedMinutesWatched&dimensions=' + dim + '&sort=-views&maxResults=25', token);
      const rows = (r.rows || []).map(function (x) {
        return { label: x[0], views: x[1], seconds: Number(x[2] || 0) * 60 };
      });
      await replaceBreakdown(req, channel, kind, rows);
    } catch (e) {
      console.warn('[youtube] ' + kind + ' breakdown failed for channel ' + channel.id + ': ' + e.message);
    }
  });
}


// ---------------------------------------------------------------- extra data
async function clearWhere(req, table, where) {
  const rows = await ds.select(req, 'SELECT ROWID FROM ' + table + ' WHERE ' + where + ' LIMIT 300');
  if (rows.length) await withRetry(function () { return ds.table(req, table).deleteRows(rows.map(function (r) { return String(r.ROWID); })); });
}

async function uploadIdOf(req, channel, videoId) {
  const rows = await ds.select(req,
    "SELECT ROWID FROM uploads WHERE channel_id = " + channel.id + " AND external_id = '" + ds.esc(videoId) + "' LIMIT 1");
  return rows.length ? String(rows[0].ROWID) : null;
}

// Playlists of the channel (youtube.readonly is enough).
async function syncPlaylists(req, channel, token) {
  await clearWhere(req, 'playlists', 'channel_id = ' + channel.id);
  const r = await gfetch(`${API}/playlists?part=snippet,contentDetails&mine=true&maxResults=50`, token);
  for (const p of (r.items || [])) {
    await ds.table(req, 'playlists').insertRow({
      channel_id: String(channel.id), playlist_id: p.id,
      title: String((p.snippet && p.snippet.title) || '').slice(0, 250),
      item_count: Number((p.contentDetails && p.contentDetails.itemCount) || 0),
      published_at: ds.fmtDT(p.snippet && p.snippet.publishedAt ? new Date(p.snippet.publishedAt) : null)
    });
  }
  // the videos in each playlist (first 10 playlists, up to 50 items each)
  await clearWhere(req, 'playlist_items', 'channel_id = ' + channel.id);
  const lists = (r.items || []).slice(0, 10);
  for (const p of lists) {
    try {
      const items = await gfetch(`${API}/playlistItems?part=contentDetails&playlistId=${p.id}&maxResults=50`, token);
      let pos = 0;
      for (const it of (items.items || [])) {
        pos += 1;
        await ds.table(req, 'playlist_items').insertRow({
          channel_id: String(channel.id), playlist_id: p.id,
          video_id: (it.contentDetails && it.contentDetails.videoId) || '', position: pos
        });
      }
    } catch (e) { console.warn('[youtube] playlist items failed for ' + p.id + ': ' + e.message); }
  }
  return (r.items || []).length;
}

// Per-video daily series (views / watch time / likes / comments / shares).
async function syncVideoDaily(req, channel, token, videoIds) {
  const start = isoDaysAgo(30);
  const end = isoDaysAgo(0);
  await pool(videoIds, 4, async function (vid) {
    try {
      const upId = await uploadIdOf(req, channel, vid);
      if (!upId) return;
      await clearWhere(req, 'video_daily', 'upload_id = ' + upId);
      const r = await gfetch(
        `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
        '&metrics=views,estimatedMinutesWatched,likes,comments,shares&dimensions=day' +
        '&filters=video==' + encodeURIComponent(vid), token);
      const daily = (r.rows || []).map(function (row) {
        return {
          upload_id: upId, channel_id: String(channel.id), day: row[0],
          views: Math.round(Number(row[1] || 0)),
          watch_time_seconds: Math.round(Number(row[2] || 0) * 60),
          likes: Math.round(Number(row[3] || 0)), comments: Math.round(Number(row[4] || 0)),
          shares: Math.round(Number(row[5] || 0))
        };
      });
      if (daily.length) await withRetry(function () { return ds.table(req, 'video_daily').insertRows(daily); });
    } catch (e) { console.warn('[youtube] video daily failed for ' + vid + ': ' + e.message); }
  });
}

// Extra traffic breakdowns: search terms, external sites, playback location,
// subscriber status, device OS.
async function syncTrafficDetails(req, channel, token) {
  const start = isoDaysAgo(30);
  const end = isoDaysAgo(0);
  const base = `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}&metrics=views,estimatedMinutesWatched`;

  const SIMPLE = [
    ['playback_location', 'insightPlaybackLocationType', ''],
    ['device_os', 'operatingSystem', '']
  ];
  await pool(SIMPLE, 2, async function (pair) {
    const kind = pair[0], dim = pair[1];
    try {
      const r = await gfetch(`${base}&dimensions=${dim}&sort=-views&maxResults=25`, token);
      const rows = (r.rows || []).map(function (x) { return { label: x[0], views: x[1], seconds: Number(x[2] || 0) * 60 }; });
      await replaceBreakdown(req, channel, kind, rows);
    } catch (e) { console.warn('[youtube] ' + kind + ' failed for channel ' + channel.id + ': ' + e.message); }
  });

  const FILTERED = [
    ['search_term', 'insightTrafficSourceDetail', 'insightTrafficSourceType==YT_SEARCH'],
    ['external_site', 'insightTrafficSourceDetail', 'insightTrafficSourceType==EXT_URL']
  ];
  await pool(FILTERED, 2, async function (t) {
    const kind = t[0], dim = t[1], filter = t[2];
    try {
      const r = await gfetch(`${base}&dimensions=${dim}&filters=${encodeURIComponent(filter)}&sort=-views&maxResults=25`, token);
      const rows = (r.rows || []).map(function (x) { return { label: x[0], views: x[1], seconds: Number(x[2] || 0) * 60 }; });
      await replaceBreakdown(req, channel, kind, rows);
    } catch (e) { console.warn('[youtube] ' + kind + ' failed for channel ' + channel.id + ': ' + e.message); }
  });
}

// Top comments + a few replies for the given videos (needs youtube.force-ssl).
async function syncComments(req, channel, token, videoIds) {
  await pool(videoIds, 3, async function (vid) {
    try {
      const upId = await uploadIdOf(req, channel, vid);
      if (!upId) return;
      await clearWhere(req, 'comments', 'upload_id = ' + upId);
      const r = await gfetch(`${API}/commentThreads?part=snippet,replies&videoId=${vid}&maxResults=50&order=relevance`, token);
      const rows = [];
      for (const t of (r.items || [])) {
        const top = t.snippet && t.snippet.topLevelComment;
        if (!top || !top.snippet) continue;
        rows.push({
          upload_id: upId, channel_id: String(channel.id), comment_id: top.id,
          author: String(top.snippet.authorDisplayName || '').slice(0, 120),
          text: String(top.snippet.textDisplay || top.snippet.textOriginal || '').replace(/\s+/g, ' ').slice(0, 250),
          likes: Number(top.snippet.likeCount || 0), is_reply: 'false',
          published_at: ds.fmtDT(top.snippet.publishedAt ? new Date(top.snippet.publishedAt) : null)
        });
        for (const c of (((t.replies || {}).comments) || []).slice(0, 10)) {
          const cs = c.snippet || {};
          rows.push({
            upload_id: upId, channel_id: String(channel.id), comment_id: c.id,
            author: String(cs.authorDisplayName || '').slice(0, 120),
            text: String(cs.textDisplay || cs.textOriginal || '').replace(/\s+/g, ' ').slice(0, 250),
            likes: Number(cs.likeCount || 0), is_reply: 'true',
            published_at: ds.fmtDT(cs.publishedAt ? new Date(cs.publishedAt) : null)
          });
        }
      }
      if (rows.length) await withRetry(function () { return ds.table(req, 'comments').insertRows(rows); });
    } catch (e) {
      console.warn('[youtube] comments failed for ' + vid + ': ' + e.message);
    }
  });
}

// Audience-retention curve: 100 buckets of elapsedVideoTimeRatio (needs enough views).
async function syncRetention(req, channel, token, videoIds) {
  const start = isoDaysAgo(30);
  const end = isoDaysAgo(0);
  await pool(videoIds, 3, async function (vid) {
    try {
      const upId = await uploadIdOf(req, channel, vid);
      if (!upId) return;
      await clearWhere(req, 'retention', 'upload_id = ' + upId);
      const r = await gfetch(
        `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
        '&metrics=audienceWatchRatio,relativeRetentionPerformance&dimensions=elapsedVideoTimeRatio' +
        '&filters=video==' + encodeURIComponent(vid), token);
      const rows = (r.rows || []).map(function (x) {
        return { upload_id: upId, channel_id: String(channel.id), bucket: Number(x[0] || 0),
          watch_ratio: Number(x[1] || 0), relative_perf: Number(x[2] || 0) };
      });
      if (rows.length) await withRetry(function () { return ds.table(req, 'retention').insertRows(rows); });
    } catch (e) {
      console.warn('[youtube] retention failed for ' + vid + ': ' + e.message);
    }
  });
}

// Traffic sources per video (video x insightTrafficSourceType).
async function syncVideoTraffic(req, channel, token) {
  await clearWhere(req, 'video_breakdown', 'channel_id = ' + channel.id);
  const upRows = await ds.select(req,
    'SELECT ROWID, external_id FROM uploads WHERE channel_id = ' + channel.id + ' LIMIT 300');
  const map = {};
  upRows.forEach(function (r) { if (r.external_id) map[r.external_id] = String(r.ROWID); });
  const start = isoDaysAgo(30);
  const end = isoDaysAgo(0);
  let startIndex = 1;
  while (startIndex <= 101) {
    const r = await gfetch(
      `${ANALYTICS}?ids=channel==MINE&startDate=${start}&endDate=${end}` +
      '&metrics=views,estimatedMinutesWatched&dimensions=video,insightTrafficSourceType&sort=-views' +
      '&maxResults=50&startIndex=' + startIndex, token);
    const rows = r.rows || [];
    const batch = [];
    for (const row of rows) {
      const upId = map[row[0]];
      if (!upId) continue;
      batch.push({
        upload_id: upId, channel_id: String(channel.id), kind: 'traffic_source',
        label: String(row[1] || '').slice(0, 120),
        views: Math.round(Number(row[2] || 0)), watch_time_seconds: Math.round(Number(row[3] || 0) * 60)
      });
    }
    if (batch.length) await withRetry(function () { return ds.table(req, 'video_breakdown').insertRows(batch); });
    if (rows.length < 50) break;
    startIndex += 50;
  }
}

async function syncYouTube(req, channel, onQuick) {
  const token = await googleAccessToken(req, channel);

  // Revenue currency: the AdSense account's own currency when we can read it,
  // otherwise whatever is stored (user choice), otherwise USD.
  const detected = await detectAdsenseCurrency(token);
  const currency = (detected || channel.currency || process.env.YOUTUBE_CURRENCY || 'USD').toUpperCase();
  channel.currency = currency;

  const ch = await gfetch(`${API}/channels?part=snippet,statistics,contentDetails,brandingSettings,topicDetails&mine=true`, token);
  const item = ch.items && ch.items[0];
  if (!item) throw new Error('No YouTube channel on this Google account');
  const uploadsPlaylist = item.contentDetails.relatedPlaylists.uploads;

  const branding = item.brandingSettings || {};
  await updateChannel(req, channel.id, {
    name: item.snippet.title,
    handle: item.snippet.customUrl || '',
    followers: Number(item.statistics.subscriberCount || 0),
    avatar_url: (item.snippet.thumbnails && (item.snippet.thumbnails.medium || item.snippet.thumbnails.default) &&
      (item.snippet.thumbnails.medium || item.snippet.thumbnails.default).url) || null,
    description: (item.snippet.description || '').slice(0, 250) || null,
    banner: (branding.image && branding.image.bannerExternalUrl) || null,
    country: item.snippet.country || null,
    channel_created_at: ds.fmtDT(item.snippet.publishedAt ? new Date(item.snippet.publishedAt) : null),
    total_views: Number(item.statistics.viewCount || 0),
    video_count: Number(item.statistics.videoCount || 0),
    keywords: (branding.channel && branding.channel.keywords) ? String(branding.channel.keywords).slice(0, 250) : null,
    default_language: item.snippet.defaultLanguage || null,
    trailer_video_id: (branding.channel && branding.channel.unsubscribedTrailer) || null,
    currency,
    topics: (item.topicDetails && item.topicDetails.topicCategories)
      ? item.topicDetails.topicCategories.map(function (u) { return String(u).split('/').pop(); }).join(', ').slice(0, 250)
      : null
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
    const v = await gfetch(`${API}/videos?part=snippet,statistics,contentDetails,status&id=${batch.join(',')}`, token);
    for (const vid of (v.items || [])) await upsertVideo(req, channel, vid);
  }

  // quick phase done — the uploads list and their stats are stored, so the page can
  // show fresh data while the slow analytics pass continues
  if (onQuick) { try { await onQuick(); } catch (e) { /* best effort */ } }

  await syncYouTubeAnalytics(req, channel, token);

  // top videos by views feed the comment + retention fetches (kept small for quota)
  let topIds = [];
  try {
    const topRows = await ds.select(req,
      'SELECT ROWID, external_id FROM uploads WHERE channel_id = ' + channel.id + ' ORDER BY views DESC LIMIT 8');
    topIds = topRows.map(function (r) { return r.external_id; }).filter(Boolean);
  } catch (e) { console.warn('[youtube] top videos lookup failed: ' + e.message); }

  try { await syncPlaylists(req, channel, token); } catch (e) { console.warn('[youtube] playlists failed: ' + e.message); }
  try { await syncVideoTraffic(req, channel, token); } catch (e) { console.warn('[youtube] video traffic failed: ' + e.message); }
  try { await syncComments(req, channel, token, topIds.slice(0, 10)); } catch (e) { console.warn('[youtube] comments failed: ' + e.message); }
  try { await syncRetention(req, channel, token, topIds.slice(0, 5)); } catch (e) { console.warn('[youtube] retention failed: ' + e.message); }
  try { await syncVideoDaily(req, channel, token, topIds.slice(0, 5)); } catch (e) { console.warn('[youtube] video daily failed: ' + e.message); }
  try { await syncTrafficDetails(req, channel, token); } catch (e) { console.warn('[youtube] traffic details failed: ' + e.message); }

  return { videos: ids.length };
}

module.exports = { syncYouTube };
