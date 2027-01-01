'use strict';
const express = require('express');
const ds = require('./ds');
const { readSession } = require('./lib/session');
const { syncChannel, syncUser } = require('./sync');
const jobs = require('./jobs');

const router = express.Router();

function auth(req, res, next) {
  const s = readSession(req);
  if (!s) return res.status(401).json({ error: 'Not signed in' });
  req.userId = s.uid;
  next();
}

const num = (v) => Number(v || 0);

// ---- dates: the Data Store keeps datetimes in IST (project timezone) ----
const IST_MS = 5.5 * 3600 * 1000;
function istDate(d) { return new Date(new Date(d).getTime() + IST_MS); }
function weekStart(d) {
  const x = istDate(d);
  const day = (x.getUTCDay() + 6) % 7; // Monday = 0
  x.setUTCDate(x.getUTCDate() - day);
  x.setUTCHours(0, 0, 0, 0);
  return new Date(x.getTime() - IST_MS);
}
function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
}
// Bucket rows into the last `weeks` weeks (Monday-based, IST), zero-filled.
function bucketWeeks(rows, weeks, field) {
  const key = field || 'views';
  const buckets = new Map();
  for (const r of rows) {
    if (!r.publish_at) continue;
    const k = ds.istKey(weekStart(r.publish_at));
    buckets.set(k, (buckets.get(k) || 0) + num(r[key]));
  }
  const out = [];
  const thisWeek = weekStart(new Date());
  for (let i = weeks - 1; i >= 0; i--) {
    const d = new Date(thisWeek.getTime() - i * 7 * 86400000);
    const k = ds.istKey(d);
    out.push({ week: k, label: 'W' + String(isoWeek(istDate(d))).padStart(2, '0'), views: buckets.get(k) || 0 });
  }
  return out;
}
function monthStart() {
  const n = istDate(new Date());
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1) - IST_MS);
}
function daysFromNow(days) { return new Date(Date.now() + days * 86400000); }

function mapChannel(r) {
  return {
    id: r.ROWID, platform: r.platform, platform_id: r.platform_id, name: r.name, handle: r.handle,
    avatar: r.avatar_url || r.avatar, followers: num(r.followers), connected_at: ds.parseDT(r.connected_at),
    last_synced_at: ds.parseDT(r.last_synced_at),
    description: r.description || null, banner: r.banner || null, country: r.country || null,
    channel_created_at: ds.parseDT(r.channel_created_at), total_views: num(r.total_views),
    video_count: num(r.video_count), keywords: r.keywords || null, default_language: r.default_language || null,
    topics: r.topics || null, trailer_video_id: r.trailer_video_id || null,
    website: r.website || null, category: r.category || null, phone: r.phone || null, email: r.email || null,
    currency: r.currency || (r.platform === 'youtube' ? 'USD' : 'INR')
  };
}
function mapUpload(r) {
  return {
    id: r.ROWID, channel_id: r.channel_id, title: r.title, description: r.description, format: r.format,
    status: r.status, publish_at: ds.parseDT(r.publish_at), video_url: r.video_url,
    thumbnail_url: r.thumb_url || r.thumbnail_url,
    views: num(r.views), likes: num(r.likes), comments: num(r.comments), saves: num(r.saves), shares: num(r.shares),
    watch_time_seconds: num(r.watch_time_seconds), revenue_cents: num(r.revenue_cents), source: r.source,
    avg_view_duration_seconds: num(r.avg_view_duration_seconds), avg_view_percentage: num(r.avg_view_percentage),
    impressions: num(r.impressions), impressions_ctr: num(r.impressions_ctr),
    duration_seconds: num(r.duration_seconds), tags: r.tags || null, privacy_status: r.privacy_status || null,
    category: r.category || null, clicks: num(r.clicks), reactions: r.reactions || null,
    reach: num(r.reach), total_interactions: num(r.total_interactions), skip_rate: num(r.skip_rate),
    created_at: ds.parseDT(r.created_at)
  };
}
function sortByDate(a, b) { return (b.publish_at ? b.publish_at.getTime() : 0) - (a.publish_at ? a.publish_at.getTime() : 0); }

async function loadAll(req, uid) {
  const chRows = await ds.select(req, 'SELECT * FROM channels WHERE user_id = ' + uid + ' LIMIT 200');
  const upRows = await ds.select(req, 'SELECT * FROM uploads WHERE user_id = ' + uid + ' LIMIT 300');
  const channels = chRows.map(mapChannel);
  const uploads = upRows.map(mapUpload);
  const chById = new Map(channels.map((c) => [String(c.id), c]));
  return { channels, uploads, chById };
}
function withChannel(u, chById) {
  const c = chById.get(String(u.channel_id));
  return Object.assign({}, u, { channel: c ? c.name : null, platform: c ? c.platform : null });
}

// ------------------------------------------------------------------ me
router.get('/me', async (req, res) => {
  const s = readSession(req);
  if (!s) return res.json({ user: null });
  try {
    const rows = await ds.select(req, 'SELECT * FROM users WHERE ROWID = ' + s.uid);
    const u = rows[0];
    res.json({ user: u ? { id: u.ROWID, email: u.email, name: u.name, avatar: u.avatar } : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ------------------------------------------------------------------ overview
router.get('/overview', auth, async (req, res) => {
  try {
    let { channels, uploads, chById } = await loadAll(req, req.userId);
    const only = req.query.channel ? String(req.query.channel) : null;
    if (only) {
      channels = channels.filter((c) => String(c.id) === only);
      uploads = uploads.filter((u) => String(u.channel_id) === only);
    }
    const ms = monthStart();
    const now = new Date();
    const in14 = daysFromNow(14);
    const since30 = daysFromNow(-30);

    const upcoming = uploads.filter((u) => u.status === 'scheduled' && u.publish_at && u.publish_at >= now)
      .sort((a, b) => a.publish_at - b.publish_at).slice(0, 5).map((u) => withChannel(u, chById));
    const recent = uploads.filter((u) => u.status === 'published').sort(sortByDate).slice(0, 5).map((u) => withChannel(u, chById));

    res.json({
      kpi: {
        uploadsMonth: uploads.filter((u) => u.status === 'published' && u.publish_at && u.publish_at >= ms).length,
        scheduled14d: uploads.filter((u) => u.status === 'scheduled' && u.publish_at && u.publish_at >= now && u.publish_at <= in14).length,
        views30d: uploads.filter((u) => u.publish_at && u.publish_at >= since30).reduce((a, u) => a + u.views, 0),
        audience: channels.reduce((a, c) => a + c.followers, 0),
        channels: channels.length
      },
      weekly: bucketWeeks(uploads, 8),
      upcoming,
      recent
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ------------------------------------------------------------------ uploads
// ---------------------------------------------------------------- search
// Primary path: Catalyst CloudScale Search (full-text over the indexed
// uploads.title + search_text columns). If it fails, the fallback index is kept
// in Catalyst Cache for 60s; a failure starts a 5-minute cooldown during which
// CloudScale is skipped entirely.
const SEARCH_TIMEOUT_MS = 3000;
const SEARCH_DEGRADED_MS = 5 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 60 * 1000;
const SEARCH_CACHE_MAX = 500 * 1024;
let searchDegradedUntil = 0;

function withTimeout(promise, ms) {
  return new Promise(function (resolve, reject) {
    const t = setTimeout(function () { reject(new Error('CloudScale Search timed out after ' + ms + 'ms')); }, ms);
    promise.then(function (v) { clearTimeout(t); resolve(v); },
                 function (e) { clearTimeout(t); reject(e); });
  });
}

async function readFallbackIndex(req, uid) {
  try {
    const raw = await ds.cache(req).getValue('search:index:' + uid);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (obj && obj.at && Array.isArray(obj.docs) && Date.now() - obj.at < SEARCH_CACHE_TTL_MS) return obj.docs;
  } catch (e) { /* cache miss or error */ }
  return null;
}

async function writeFallbackIndex(req, uid, docs) {
  try {
    const payload = JSON.stringify({ at: Date.now(), docs: docs });
    if (payload.length > SEARCH_CACHE_MAX) return;   // too big for the cache — skip
    // the Cache API expires in hours; the 60s freshness is enforced on read
    await ds.cache(req).put('search:index:' + uid, payload, 1);
  } catch (e) { console.warn('[search] cache write failed: ' + e.message); }
}

async function markSearchDegraded(req) {
  searchDegradedUntil = Date.now() + SEARCH_DEGRADED_MS;
  try { await ds.cache(req).put('search:degraded', String(searchDegradedUntil), 1); } catch (e) { /* best effort */ }
}

function tokenize(q) {
  return String(q || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
}

function toDoc(r, chById) {
  const c = chById.get(String(r.channel_id));
  const title = String(r.title || '');
  const description = String(r.description || '');
  return {
    id: String(r.ROWID), title: title, description: description,
    format: r.format || null, status: r.status || null,
    publish_at: r.publish_at || null, views: num(r.views), likes: num(r.likes), comments: num(r.comments),
    duration_seconds: num(r.duration_seconds),
    channel_id: String(r.channel_id || ''), channel: c ? c.name : null, platform: c ? c.platform : null,
    thumbnail_url: r.thumb_url || r.thumbnail_url || null,
    _title: title.toLowerCase(), _desc: description.toLowerCase()
  };
}

async function channelsById(req, uid) {
  const rows = await ds.select(req, 'SELECT ROWID, name, platform FROM channels WHERE user_id = ' + uid + ' LIMIT 200');
  return new Map(rows.map(function (c) { return [String(c.ROWID), c]; }));
}

// Full rows for a set of ROWIDs (OR chain, 100 per query — ZCQL has no IN here).
async function rowsByIds(req, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const where = chunk.map(function (id) { return "ROWID = '" + ds.esc(id) + "'"; }).join(' OR ');
    const rows = await ds.select(req, 'SELECT * FROM uploads WHERE ' + where + ' LIMIT 300');
    for (const r of rows) out.push(r);
  }
  return out;
}

// Catalyst CloudScale Search — keywords are comma separated and match any word,
// so the caller still applies the AND semantics + ranking.
async function catalystSearch(req, terms) {
  const res = await ds.search(req).executeSearchQuery({
    search: terms.join(','),
    search_table_columns: { uploads: ['title', 'search_text'] },
    select_table_columns: { uploads: ['ROWID', 'title', 'description', 'format', 'status', 'publish_at',
      'views', 'likes', 'comments', 'duration_seconds', 'channel_id', 'thumbnail_url', 'thumb_url', 'user_id'] },
    start: 0, end: 200
  });
  return (res && res.uploads) || [];
}

// Fallback index: every upload of the user, paged out of the Data Store.
async function buildSearchDocs(req, uid) {
  const chById = await channelsById(req, uid);
  const docs = [];
  for (let off = 0; off < 5000; off += 300) {
    const page = await ds.select(req,
      'SELECT ROWID, title, description, format, status, publish_at, views, likes, comments, duration_seconds,' +
      ' channel_id, thumbnail_url, thumb_url FROM uploads WHERE user_id = ' + uid +
      ' LIMIT 300 OFFSET ' + off);
    for (const r of page) docs.push(toDoc(r, chById));
    if (page.length < 300) break;
  }
  return docs;
}

function searchScore(doc, terms) {
  let score = 0;
  for (const t of terms) {
    const i = doc._title.indexOf(t);
    if (i === 0) score += 120;              // title starts with the word
    else if (i > 0) score += 70;            // title contains it
    else if (doc._desc.indexOf(t) >= 0) score += 25;
    else if (doc.channel && String(doc.channel).toLowerCase().indexOf(t) >= 0) score += 15;
    else return 0;                           // every word must match somewhere
  }
  return score;
}

function runSearch(docs, q, filters) {
  const terms = tokenize(q);
  if (!terms.length) return [];
  const from = filters.from ? String(filters.from).slice(0, 10) : '';
  const to = filters.to ? String(filters.to).slice(0, 10) : '';
  const hits = [];
  for (const d of docs) {
    if (filters.platform && d.platform !== filters.platform) continue;
    if (filters.status && d.status !== filters.status) continue;
    if (filters.channel && d.channel_id !== String(filters.channel)) continue;
    const day = String(d.publish_at || '').slice(0, 10);
    if (from && (!day || day < from)) continue;
    if (to && (!day || day > to)) continue;
    const s = searchScore(d, terms);
    if (s > 0) hits.push({ d: d, s: s });
  }
  hits.sort(function (a, b) { return (b.s - a.s) || (b.d.views - a.d.views); });
  return hits.map(function (h) { return h.d; });
}

// Search one user's uploads. Returns the ranked docs plus where they came from.
async function searchUploads(req, uid, q, filters) {
  const terms = tokenize(q);
  if (!terms.length) return { docs: [], source: 'none' };

  // After a failure, skip CloudScale for the cooldown window.
  const degraded = Date.now() < searchDegradedUntil;

  if (!degraded) {
    try {
      const hits = await withTimeout(catalystSearch(req, terms), SEARCH_TIMEOUT_MS);
      // CloudScale Search answers with the indexed columns; when the rest is not
      // included, load the full rows by ROWID.
      let rows = hits;
      if (hits.length && hits[0].channel_id === undefined) {
        const ids = hits.map(function (h) { return String(h.ROWID || h.id || ''); }).filter(Boolean);
        rows = ids.length ? await rowsByIds(req, ids) : [];
      }
      const chById = await channelsById(req, uid);
      const docs = rows
        .filter(function (r) { return String(r.user_id) === String(uid); })   // search spans the project
        .map(function (r) { return toDoc(r, chById); });
      return { docs: runSearch(docs, q, filters), source: 'catalyst' };
    } catch (e) {
      console.warn('[search] CloudScale Search failed (' + e.message + ') — falling back to the Catalyst Cache index for ' +
        Math.round(SEARCH_DEGRADED_MS / 60000) + ' min');
      await markSearchDegraded(req);
    }
  }

  // Fallback: the index snapshot in Catalyst Cache, else rebuild it from the Data Store.
  let docs = await readFallbackIndex(req, uid);
  if (!docs) {
    docs = await buildSearchDocs(req, uid);
    await writeFallbackIndex(req, uid, docs);
  }
  return { docs: runSearch(docs, q, filters), source: 'cache' };
}

// /api/search is also callable with the cron secret for diagnostics
// (?key=CRON_SECRET) — otherwise it needs the signed-in session.
router.get('/search', async (req, res) => {
  try {
    const cronKey = req.headers['x-cron-secret'] || req.query.key;
    let uid = null;
    if (cronKey && process.env.CRON_SECRET && cronKey === process.env.CRON_SECRET) {
      uid = req.query.user_id ? String(req.query.user_id) : null;
      if (!uid) {
        const u = await ds.select(req, 'SELECT ROWID FROM users LIMIT 1');
        uid = u[0] ? String(u[0].ROWID) : null;
      }
    } else {
      const s = readSession(req);
      if (!s) return res.status(401).json({ error: 'Not signed in' });
      uid = s.uid;
    }
    if (!uid) return res.json({ q: '', total: 0, uploads: [] });

    const q = String(req.query.q || '').trim();
    // diagnostics: ?force=cache exercises the Catalyst Cache fallback path
    if (req.query.force === 'cache') searchDegradedUntil = Date.now() + 1500;
    const t0 = Date.now();
    const r = await searchUploads(req, uid, q, {
      platform: req.query.platform || '', status: req.query.status || '', channel: req.query.channel || '',
      from: req.query.from || '', to: req.query.to || ''
    });
    res.json({
      q: q, total: r.docs.length, source: r.source, ms: Date.now() - t0,
      uploads: r.docs.slice(0, 50).map(function (d) {
        const out = Object.assign({}, d);
        delete out._title; delete out._desc;
        return out;
      })
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/uploads', auth, async (req, res) => {
  try {
    const filters = {
      platform: req.query.platform || '', status: req.query.status || '', channel: req.query.channel || '',
      from: req.query.from || '', to: req.query.to || ''
    };
    const q = String(req.query.q || '').trim();
    // paging: the list page asks for a page at a time (10, then 5 more…)
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    // a query goes through the same search path (Catalyst Search, ranked)
    if (q) {
      const r0 = await searchUploads(req, req.userId, q, filters);
      const chTotals = {};
      for (const d of r0.docs) chTotals[String(d.channel_id)] = (chTotals[String(d.channel_id)] || 0) + 1;
      const hits = r0.docs.slice(offset, offset + limit).map(function (d) {
        const out = Object.assign({}, d);
        delete out._title; delete out._desc;
        return out;
      });
      return res.json({ uploads: hits, total: r0.docs.length, channelTotals: chTotals, offset: offset, limit: limit, q: q });
    }

    // no query: the full list, paged out of the Data Store (300-row ZCQL cap)
    const chRows = await ds.select(req, 'SELECT * FROM channels WHERE user_id = ' + req.userId + ' LIMIT 200');
    const channels = chRows.map(mapChannel);
    const chById = new Map(channels.map((c) => [String(c.id), c]));
    let rows = [];
    for (let off = 0; off < 5000; off += 300) {
      const page = await ds.select(req,
        'SELECT * FROM uploads WHERE user_id = ' + req.userId + ' LIMIT 300 OFFSET ' + off);
      for (const r of page) rows.push(withChannel(mapUpload(r), chById));
      if (page.length < 300) break;
    }
    if (filters.platform) rows = rows.filter((u) => u.platform === filters.platform);
    if (filters.channel) rows = rows.filter((u) => String(u.channel_id) === String(filters.channel));
    if (filters.status) rows = rows.filter((u) => u.status === filters.status);
    if (filters.from) rows = rows.filter((u) => u.publish_at && String(u.publish_at).slice(0, 10) >= String(filters.from).slice(0, 10));
    if (filters.to) rows = rows.filter((u) => u.publish_at && String(u.publish_at).slice(0, 10) <= String(filters.to).slice(0, 10));
    rows.sort((a, b) => (b.publish_at || b.created_at || 0) - (a.publish_at || a.created_at || 0));
    const chTotals = {};
    for (const u of rows) chTotals[String(u.channel_id)] = (chTotals[String(u.channel_id)] || 0) + 1;
    res.json({ uploads: rows.slice(offset, offset + limit), total: rows.length, channelTotals: chTotals, offset: offset, limit: limit });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/uploads/:id', auth, async (req, res) => {
  try {
    const id = String(req.params.id);
    const rows = await ds.select(req, 'SELECT * FROM uploads WHERE ROWID = ' + id + ' AND user_id = ' + req.userId);
    if (!rows.length) return res.status(404).json({ error: 'Upload not found' });
    const upload = mapUpload(rows[0]);

    let channel = null;
    if (upload.channel_id) {
      const chRows = await ds.select(req, 'SELECT * FROM channels WHERE ROWID = ' + upload.channel_id + ' LIMIT 1');
      if (chRows.length) channel = mapChannel(chRows[0]);
    }

    const cRows = await ds.select(req, 'SELECT * FROM comments WHERE upload_id = ' + id + ' LIMIT 100');
    const comments = cRows.map((c) => ({
      id: c.comment_id, author: c.author, text: c.text, likes: num(c.likes),
      is_reply: c.is_reply === 'true', published_at: ds.parseDT(c.published_at)
    }));

    const rRows = await ds.select(req, 'SELECT * FROM retention WHERE upload_id = ' + id + ' LIMIT 300');
    const retention = rRows.map((r) => ({
      bucket: num(r.bucket), watch_ratio: num(r.watch_ratio), relative_perf: num(r.relative_perf)
    })).sort((a, b) => a.bucket - b.bucket);

    const bRows = await ds.select(req, 'SELECT * FROM video_breakdown WHERE upload_id = ' + id + ' LIMIT 100');
    const traffic = bRows.map((b) => ({ label: b.label, views: num(b.views), watch_time_seconds: num(b.watch_time_seconds) }))
      .sort((a, b) => b.views - a.views);

    const dRows = await ds.select(req, 'SELECT * FROM video_daily WHERE upload_id = ' + id + ' LIMIT 100');
    const daily = dRows.map((r) => ({
      day: ds.parseDT(r.day), views: num(r.views), watch_time_seconds: num(r.watch_time_seconds),
      likes: num(r.likes), comments: num(r.comments), shares: num(r.shares)
    })).sort((a, b) => a.day - b.day);

    res.json({
      upload: Object.assign({}, upload, { channel: channel ? channel.name : null, platform: channel ? channel.platform : null }),
      channel, comments, retention, traffic, daily
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const FORMATS = ['video', 'short', 'reel', 'post'];
const STATUSES = ['published', 'scheduled', 'draft'];

router.post('/uploads', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    if (!title) return res.status(400).json({ error: 'Title is required' });

    const channelId = b.channel_id ? String(b.channel_id) : null;
    if (channelId) {
      const ch = await ds.select(req, 'SELECT ROWID FROM channels WHERE ROWID = ' + channelId + ' AND user_id = ' + req.userId);
      if (!ch.length) return res.status(400).json({ error: 'Unknown channel' });
    }

    const format = FORMATS.includes(b.format) ? b.format : 'video';
    const status = STATUSES.includes(b.status) ? b.status : 'published';
    const publishAt = b.publish_at ? new Date(b.publish_at) : null;
    if (status === 'scheduled' && !publishAt) return res.status(400).json({ error: 'A scheduled upload needs a publish date' });

    const row = await ds.table(req, 'uploads').insertRow({
      user_id: String(req.userId), channel_id: channelId, title,
      description: b.description || null, format, status,
      publish_at: ds.fmtDT(publishAt), video_url: b.video_url || null,
      thumbnail_url: b.thumbnail_url || null, views: 0, likes: 0, comments: 0, saves: 0, shares: 0,
      watch_time_seconds: 0, revenue_cents: 0, source: 'manual',
      created_at: ds.fmtDT(new Date()), updated_at: ds.fmtDT(new Date())
    });
    res.status(201).json({ upload: mapUpload(row) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/uploads/:id', auth, async (req, res) => {
  try {
    const id = String(req.params.id);
    const own = await ds.select(req, 'SELECT ROWID FROM uploads WHERE ROWID = ' + id + ' AND user_id = ' + req.userId);
    if (!own.length) return res.status(404).json({ error: 'Upload not found' });

    const b = req.body || {};
    const row = { ROWID: id, updated_at: ds.fmtDT(new Date()) };
    let n = 0;
    if (b.title !== undefined) { row.title = String(b.title).trim(); n++; }
    if (b.description !== undefined) { row.description = b.description; n++; }
    if (b.format !== undefined && FORMATS.includes(b.format)) { row.format = b.format; n++; }
    if (b.status !== undefined && STATUSES.includes(b.status)) { row.status = b.status; n++; }
    if (b.publish_at !== undefined) { row.publish_at = b.publish_at ? ds.fmtDT(new Date(b.publish_at)) : null; n++; }
    if (b.video_url !== undefined) { row.video_url = b.video_url; n++; }
    if (b.channel_id !== undefined) { row.channel_id = b.channel_id ? String(b.channel_id) : null; n++; }
    if (!n) return res.status(400).json({ error: 'Nothing to update' });

    const updated = await ds.table(req, 'uploads').updateRow(row);
    res.json({ upload: mapUpload(updated) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/uploads/:id', auth, async (req, res) => {
  try {
    const id = String(req.params.id);
    const own = await ds.select(req, 'SELECT ROWID FROM uploads WHERE ROWID = ' + id + ' AND user_id = ' + req.userId);
    if (!own.length) return res.status(404).json({ error: 'Upload not found' });
    await ds.table(req, 'uploads').deleteRow(id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ------------------------------------------------------------------ channels
router.get('/channels', auth, async (req, res) => {
  try {
    const { channels, uploads } = await loadAll(req, req.userId);
    const ms = monthStart();
    const since = daysFromNow(-56);
    const out = channels.map((c) => {
      const mine = uploads.filter((u) => String(u.channel_id) === String(c.id));
      const month = mine.filter((u) => u.publish_at && u.publish_at >= ms).length;
      const dates = mine.map((u) => u.publish_at).filter(Boolean).sort((a, b) => b - a);
      const spark = bucketWeeks(mine.filter((u) => u.publish_at && u.publish_at >= since), 8).map((w) => w.views);
      return Object.assign({}, c, { uploads_month: month, last_upload: dates[0] || null, spark });
    });
    res.json({ channels: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/channels/:id', auth, async (req, res) => {
  try {
    const id = String(req.params.id);
    const chRows = await ds.select(req, 'SELECT * FROM channels WHERE ROWID = ' + id + ' AND user_id = ' + req.userId);
    if (!chRows.length) return res.status(404).json({ error: 'Channel not found' });
    const channel = mapChannel(chRows[0]);

    const upRows = await ds.select(req, 'SELECT * FROM uploads WHERE channel_id = ' + id + ' LIMIT 300');
    const uploads = upRows.map(mapUpload).sort(sortByDate);
    const ms = monthStart();

    const mRows = await ds.select(req, 'SELECT * FROM metrics_daily WHERE channel_id = ' + id + ' LIMIT 300');
    const since30 = daysFromNow(-30);
    const recentM = mRows.filter((m) => ds.parseDT(m.day) && ds.parseDT(m.day) >= since30);
    const sum = (f) => recentM.reduce((a, m) => a + num(m[f]), 0);
    const impSum = sum('impressions');
    const ctrWeighted = recentM.reduce((a, m) => a + num(m.impressions) * num(m.impressions_ctr), 0);
    const viewsSum = sum('views');
    const pctWeighted = recentM.reduce((a, m) => a + num(m.average_view_percentage) * num(m.views), 0);

    const pRows = await ds.select(req, 'SELECT * FROM playlists WHERE channel_id = ' + id + ' LIMIT 100');
    const playlists = pRows.map((p) => ({
      id: p.playlist_id, title: p.title, item_count: num(p.item_count), published_at: ds.parseDT(p.published_at)
    })).sort((a, b) => b.item_count - a.item_count);

    const bRows = await ds.select(req, 'SELECT * FROM metrics_breakdown WHERE channel_id = ' + id + ' LIMIT 300');
    const breakdown = {};
    for (const b of bRows) {
      (breakdown[b.kind] = breakdown[b.kind] || []).push({ label: b.label, views: num(b.views), watch_time_seconds: num(b.watch_time_seconds) });
    }

    res.json({
      channel: Object.assign({}, channel, {
        uploads_month: uploads.filter((u) => u.publish_at && u.publish_at >= ms).length,
        last_upload: uploads[0] ? uploads[0].publish_at : null
      }),
      weekly: bucketWeeks(uploads, 8),
      uploads: uploads.slice(0, 50),
      insights: {
        reach: sum('reach'), profile_views: sum('profile_views'), engagements: sum('engagements'),
        views: sum('views'), watch_time_seconds: sum('watch_time_seconds'), revenue_cents: sum('revenue_cents'),
        likes: sum('likes'), comments: sum('comments'), shares: sum('shares'),
        subscribers_gained: sum('subscribers_gained'), subscribers_lost: sum('subscribers_lost'),
        video_views: sum('video_views'), new_follows: sum('new_follows'),
        total_interactions: sum('total_interactions'), saves: sum('saves'),
        follows_gained: sum('follows_gained'), unfollows: sum('unfollows'), online_followers: sum('online_followers'),
        impressions: impSum,
        ctr: impSum ? Math.round((ctrWeighted / impSum) * 100) / 100 : 0,
        avg_view_percentage: viewsSum ? Math.round((pctWeighted / viewsSum) * 10) / 10 : 0,
        average_view_duration: viewsSum ? Math.round(sum('watch_time_seconds') / viewsSum) : 0
      },
      breakdown,
      playlists
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Everything that hangs off a channel, so a disconnect + reconnect never
// leaves the old copies behind (they showed up as duplicate uploads).
async function purgeChannelRows(req, id) {
  const tables = ['uploads', 'metrics_daily', 'metrics_breakdown', 'playlists', 'video_breakdown', 'comments', 'retention'];
  for (const t of tables) {
    const rows = await ds.select(req, 'SELECT ROWID FROM ' + t + ' WHERE channel_id = ' + id + ' LIMIT 300');
    for (const r of rows) await ds.table(req, t).deleteRow(String(r.ROWID));
  }
}

// Manual revenue-currency override (used when AdSense can't be read).
router.patch('/channels/:id', auth, async (req, res) => {
  try {
    const id = String(req.params.id);
    const own = await ds.select(req, 'SELECT ROWID FROM channels WHERE ROWID = ' + id + ' AND user_id = ' + req.userId);
    if (!own.length) return res.status(404).json({ error: 'Channel not found' });
    const cur = String((req.body && req.body.currency) || '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(cur)) return res.status(400).json({ error: 'currency must be a 3-letter code' });
    await ds.table(req, 'channels').updateRow({ ROWID: id, currency: cur });
    res.json({ ok: true, currency: cur });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/channels/:id', auth, async (req, res) => {
  try {
    const id = String(req.params.id);
    const own = await ds.select(req, 'SELECT ROWID FROM channels WHERE ROWID = ' + id + ' AND user_id = ' + req.userId);
    if (!own.length) return res.status(404).json({ error: 'Channel not found' });
    await ds.table(req, 'channels').deleteRow(id);
    await purgeChannelRows(req, id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Queue a sync for one channel. The worker in jobs.js runs it in the background; the
// client polls /api/jobs/:id — a full sync outlives the gateway's request timeout (408).
router.post('/channels/:id/sync', auth, async (req, res) => {
  try {
    const id = String(req.params.id);
    const rows = await ds.select(req, 'SELECT * FROM channels WHERE ROWID = ' + id + ' AND user_id = ' + req.userId);
    if (!rows.length) return res.status(404).json({ error: 'Channel not found' });
    jobs.setContext(req);
    const job = await jobs.enqueue(req.userId, id);
    res.json({ ok: true, jobId: job.id, status: job.status });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/jobs/:id', auth, async (req, res) => {
  try {
    jobs.setContext(req);
    const job = await jobs.getJob(String(req.userId), String(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(job);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ------------------------------------------------------------------ calendar
router.get('/calendar', auth, async (req, res) => {
  try {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : ds.istKey(new Date()).slice(0, 7);
    const from = new Date(month + '-01T00:00:00+05:30');
    const to = new Date(from.getTime());
    to.setUTCMonth(to.getUTCMonth() + 1);

    const { uploads, chById } = await loadAll(req, req.userId);
    const only = req.query.channel ? String(req.query.channel) : null;
    const mine = only ? uploads.filter((u) => String(u.channel_id) === only) : uploads;
    const now = new Date();
    const in7 = daysFromNow(7);

    res.json({
      month,
      items: mine.filter((u) => u.publish_at && u.publish_at >= from && u.publish_at < to)
        .sort((a, b) => a.publish_at - b.publish_at).map((u) => withChannel(u, chById)),
      next7: mine.filter((u) => u.publish_at && u.publish_at >= now && u.publish_at <= in7)
        .sort((a, b) => a.publish_at - b.publish_at).map((u) => withChannel(u, chById))
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ------------------------------------------------------------------ analytics
router.get('/analytics', auth, async (req, res) => {
  try {
    let { channels, uploads, chById } = await loadAll(req, req.userId);
    // optional ?channel=<id> — analytics for one channel only
    const only = req.query.channel ? String(req.query.channel) : null;
    if (only) {
      channels = channels.filter((c) => String(c.id) === only);
      uploads = uploads.filter((u) => String(u.channel_id) === only);
    }
    const since30 = daysFromNow(-30);
    const ms = monthStart();

    const last30 = uploads.filter((u) => u.publish_at && u.publish_at >= since30);
    const views = last30.reduce((a, u) => a + u.views, 0);
    const watch = last30.reduce((a, u) => a + u.watch_time_seconds, 0);

    const byChannel = channels.map((c) => {
      const mine = uploads.filter((u) => String(u.channel_id) === String(c.id) && u.publish_at && u.publish_at >= ms);
      return { id: c.id, name: c.name, platform: c.platform, uploads: mine.length, views: mine.reduce((a, u) => a + u.views, 0) };
    }).sort((a, b) => b.uploads - a.uploads);

    // subscribers / impressions come from metrics_daily (per channel)
    let subGained = 0, subLost = 0, impressions = 0, ctrWeighted = 0, avgPctWeighted = 0, avgPctWeight = 0;
    for (const c of channels) {
      const mRows = await ds.select(req, 'SELECT * FROM metrics_daily WHERE channel_id = ' + c.id + ' LIMIT 300');
      for (const m of mRows) {
        const day = ds.parseDT(m.day);
        if (!day || day < since30) continue;
        subGained += num(m.subscribers_gained);
        subLost += num(m.subscribers_lost);
        impressions += num(m.impressions);
        ctrWeighted += num(m.impressions) * num(m.impressions_ctr);
        if (num(m.views)) { avgPctWeighted += num(m.average_view_percentage) * num(m.views); avgPctWeight += num(m.views); }
      }
    }

    res.json({
      kpi: {
        views30d: views,
        watchTimeSeconds: watch,
        avgViewDurationSeconds: views ? Math.round(watch / views) : 0,
        revenueCents: last30.reduce((a, u) => a + u.revenue_cents, 0),
        uploads30d: last30.length,
        likes: last30.reduce((a, u) => a + u.likes, 0),
        comments: last30.reduce((a, u) => a + u.comments, 0),
        shares: last30.reduce((a, u) => a + u.shares, 0),
        impressions,
        ctr: impressions ? Math.round((ctrWeighted / impressions) * 100) / 100 : 0,
        subscribersGained: subGained,
        subscribersLost: subLost,
        avgViewPercentage: avgPctWeight ? Math.round((avgPctWeighted / avgPctWeight) * 10) / 10 : 0,
        currency: channels.length ? (channels[0].currency || 'USD') : 'USD'
      },
      weekly: bucketWeeks(uploads, 8),
      byChannel,
      topVideos: last30.slice().sort((a, b) => b.views - a.views).slice(0, 5).map((u) => withChannel(u, chById))
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ------------------------------------------------------------------ manual refresh (throttled)
const REFRESH_GAP_MS = 5 * 60 * 1000;

router.post('/refresh', auth, async (req, res) => {
  try {
    const uid = String(req.userId);
    const rows = await ds.select(req, 'SELECT * FROM users WHERE ROWID = ' + uid);
    if (!rows.length) return res.status(404).json({ error: 'User not found' });

    const last = ds.parseDT(rows[0].last_sync_at);
    const now = Date.now();
    if (last && now - last.getTime() < REFRESH_GAP_MS) {
      const left = Math.ceil((REFRESH_GAP_MS - (now - last.getTime())) / 60000);
      return res.status(429).json({ error: 'Please wait ' + left + ' min before refreshing again', retryAfterSeconds: Math.ceil((REFRESH_GAP_MS - (now - last.getTime())) / 1000) });
    }

    await ds.table(req, 'users').updateRow({ ROWID: uid, last_sync_at: ds.fmtDT(new Date()) });
    const chRows = await ds.select(req, 'SELECT * FROM channels WHERE user_id = ' + uid + ' LIMIT 20');
    jobs.setContext(req);
    const queued = [];
    for (const r of chRows) queued.push(await jobs.enqueue(uid, String(r.ROWID)));
    res.json({ ok: true, jobs: queued.map(function (j) { return j.id; }), refreshedAt: new Date().toISOString() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ------------------------------------------------------------------ sync trigger (external cron)
// Catalyst Cron (Job Scheduling) calls this with the CRON_SECRET header. It only
// enqueues jobs — the worker in jobs.js does the work — so it answers at once.
router.all('/sync', async (req, res) => {
  const key = req.headers['x-cron-secret'] || req.query.key;
  if (!process.env.CRON_SECRET || key !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Bad cron secret' });
  }
  try {
    jobs.setContext(req);
    const uid = req.query.user_id ? String(req.query.user_id) : null;
    const users = uid
      ? await ds.select(req, 'SELECT ROWID FROM users WHERE ROWID = ' + uid + ' LIMIT 1')
      : await ds.select(req, 'SELECT ROWID FROM users LIMIT 200');
    let queued = 0;
    for (const u of users) {
      const chRows = await ds.select(req, 'SELECT ROWID FROM channels WHERE user_id = ' + u.ROWID + ' LIMIT 50');
      for (const c of chRows) {
        try { await jobs.enqueue(String(u.ROWID), String(c.ROWID)); queued++; } catch (e) { /* skip */ }
      }
    }
    res.json({ ok: true, queued: queued, users: users.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
