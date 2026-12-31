'use strict';
const express = require('express');
const db = require('./db');
const { readSession } = require('./lib/session');
const { syncChannel, syncUser } = require('./sync');

const router = express.Router();

function auth(req, res, next) {
  const s = readSession(req);
  if (!s) return res.status(401).json({ error: 'Not signed in' });
  req.userId = s.uid;
  next();
}

const num = (v) => Number(v || 0);

// ---- date helpers: all range boundaries are computed here and passed as
// parameters, so the SQL stays plain and works on any Postgres.
function monthStartUTC() {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1));
}
function daysFromNow(days) {
  return new Date(Date.now() + days * 86400000);
}
function weekStart(d) {
  const x = new Date(d);
  const day = (x.getUTCDay() + 6) % 7; // Monday = 0
  x.setUTCDate(x.getUTCDate() - day);
  x.setUTCHours(0, 0, 0, 0);
  return x;
}
function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
}
// Bucket upload rows into the last `weeks` weeks (Monday-based), zero-filled.
function bucketWeeks(rows, weeks, field) {
  const key = field || 'views';
  const buckets = new Map();
  for (const r of rows) {
    if (!r.publish_at) continue;
    const k = weekStart(new Date(r.publish_at)).toISOString().slice(0, 10);
    buckets.set(k, (buckets.get(k) || 0) + num(r[key]));
  }
  const out = [];
  const thisWeek = weekStart(new Date());
  for (let i = weeks - 1; i >= 0; i--) {
    const d = new Date(thisWeek.getTime() - i * 7 * 86400000);
    const k = d.toISOString().slice(0, 10);
    out.push({ week: k, label: 'W' + String(isoWeek(d)).padStart(2, '0'), views: buckets.get(k) || 0 });
  }
  return out;
}
function weeksAgoBoundary(weeks) {
  return new Date(weekStart(new Date()).getTime() - (weeks - 1) * 7 * 86400000);
}

// ------------------------------------------------------------------ me
router.get('/me', (req, res) => {
  const s = readSession(req);
  if (!s) return res.json({ user: null });
  db.query('select id, email, name, avatar from users where id = $1', [s.uid])
    .then((r) => res.json({ user: r.rows[0] || null }))
    .catch((e) => res.status(500).json({ error: e.message }));
});

// ------------------------------------------------------------------ overview
router.get('/overview', auth, async (req, res) => {
  try {
    const uid = req.userId;
    const monthStart = monthStartUTC();
    const now = new Date();
    const kpi = await db.query(
      `select
         (select count(*) from uploads where user_id = $1 and status = 'published' and publish_at >= $2) as uploads_month,
         (select count(*) from uploads where user_id = $1 and status = 'scheduled' and publish_at between $3 and $4) as scheduled_14d,
         (select coalesce(sum(views), 0) from uploads where user_id = $1 and publish_at >= $5) as views_30d,
         (select coalesce(sum(followers), 0) from channels where user_id = $1) as audience,
         (select count(*) from channels where user_id = $1) as channels`,
      [uid, monthStart, now, daysFromNow(14), daysFromNow(-30)]);

    const weekRows = await db.query(
      'select publish_at, views from uploads where user_id = $1 and publish_at >= $2',
      [uid, weeksAgoBoundary(8)]);

    const upcoming = await db.query(
      `select u.id, u.title, u.format, u.status, u.publish_at, c.name as channel, c.platform
       from uploads u left join channels c on c.id = u.channel_id
       where u.user_id = $1 and u.status = 'scheduled' and u.publish_at >= $2
       order by u.publish_at asc limit 5`, [uid, now]);

    const recent = await db.query(
      `select u.id, u.title, u.format, u.status, u.publish_at, u.views, c.name as channel, c.platform
       from uploads u left join channels c on c.id = u.channel_id
       where u.user_id = $1 and u.status = 'published'
       order by u.publish_at desc limit 5`, [uid]);

    res.json({
      kpi: {
        uploadsMonth: num(kpi.rows[0].uploads_month),
        scheduled14d: num(kpi.rows[0].scheduled_14d),
        views30d: num(kpi.rows[0].views_30d),
        audience: num(kpi.rows[0].audience),
        channels: num(kpi.rows[0].channels)
      },
      weekly: bucketWeeks(weekRows.rows, 8),
      upcoming: upcoming.rows,
      recent: recent.rows
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ------------------------------------------------------------------ uploads
router.get('/uploads', auth, async (req, res) => {
  try {
    const params = [req.userId];
    const where = ['u.user_id = $1'];
    if (req.query.platform) { params.push(req.query.platform); where.push('c.platform = $' + params.length); }
    if (req.query.status) { params.push(req.query.status); where.push('u.status = $' + params.length); }
    if (req.query.q) {
      params.push('%' + req.query.q + '%');
      where.push('(u.title ilike $' + params.length + ' or coalesce(u.description, \'\') ilike $' + params.length + ')');
    }

    const r = await db.query(
      `select u.id, u.title, u.description, u.format, u.status, u.publish_at, u.video_url, u.views,
              u.likes, u.comments, u.saves, u.shares, u.watch_time_seconds, u.revenue_cents,
              c.id as channel_id, c.name as channel, c.platform
       from uploads u left join channels c on c.id = u.channel_id
       where ${where.join(' and ')}
       order by coalesce(u.publish_at, u.created_at) desc
       limit 200`, params);
    res.json({ uploads: r.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const FORMATS = ['video', 'short', 'reel', 'post'];
const STATUSES = ['published', 'scheduled', 'draft'];

router.post('/uploads', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    if (!title) return res.status(400).json({ error: 'Title is required' });

    const channelId = b.channel_id ? Number(b.channel_id) : null;
    if (channelId) {
      const ch = await db.query('select id from channels where id = $1 and user_id = $2', [channelId, req.userId]);
      if (!ch.rows.length) return res.status(400).json({ error: 'Unknown channel' });
    }

    const format = FORMATS.includes(b.format) ? b.format : 'video';
    const status = STATUSES.includes(b.status) ? b.status : 'published';
    const publishAt = b.publish_at ? new Date(b.publish_at) : null;
    if (status === 'scheduled' && !publishAt) return res.status(400).json({ error: 'A scheduled upload needs a publish date' });

    const r = await db.query(
      `insert into uploads (user_id, channel_id, title, description, format, status, publish_at, video_url, thumbnail_url)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning *`,
      [req.userId, channelId, title, b.description || null, format, status, publishAt,
       b.video_url || null, b.thumbnail_url || null]);
    res.status(201).json({ upload: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.patch('/uploads/:id', auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = req.body || {};
    const fields = [];
    const params = [];
    const set = (col, val) => { params.push(val); fields.push(col + ' = $' + params.length); };

    if (b.title !== undefined) set('title', String(b.title).trim());
    if (b.description !== undefined) set('description', b.description);
    if (b.format !== undefined && FORMATS.includes(b.format)) set('format', b.format);
    if (b.status !== undefined && STATUSES.includes(b.status)) set('status', b.status);
    if (b.publish_at !== undefined) set('publish_at', b.publish_at ? new Date(b.publish_at) : null);
    if (b.video_url !== undefined) set('video_url', b.video_url);
    if (b.channel_id !== undefined) set('channel_id', b.channel_id ? Number(b.channel_id) : null);
    if (!fields.length) return res.status(400).json({ error: 'Nothing to update' });

    params.push(id, req.userId);
    const r = await db.query(
      `update uploads set ${fields.join(', ')}, updated_at = now()
       where id = $${params.length - 1} and user_id = $${params.length} returning *`, params);
    if (!r.rows.length) return res.status(404).json({ error: 'Upload not found' });
    res.json({ upload: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/uploads/:id', auth, async (req, res) => {
  try {
    const r = await db.query('delete from uploads where id = $1 and user_id = $2 returning id', [Number(req.params.id), req.userId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Upload not found' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ------------------------------------------------------------------ channels
router.get('/channels', auth, async (req, res) => {
  try {
    const uid = req.userId;
    const r = await db.query(
      `select c.id, c.platform, c.platform_id, c.name, c.handle, c.avatar, c.followers, c.connected_at, c.last_synced_at,
              coalesce(u.uploads_month, 0) as uploads_month, u.last_upload
       from channels c
       left join (
         select channel_id,
                sum(case when publish_at >= $2 then 1 else 0 end) as uploads_month,
                max(publish_at) as last_upload
         from uploads where user_id = $1 group by channel_id
       ) u on u.channel_id = c.id
       where c.user_id = $1 order by c.id`, [uid, monthStartUTC()]);

    const sparkRows = await db.query(
      'select channel_id, publish_at, views from uploads where user_id = $1 and publish_at >= $2',
      [uid, weeksAgoBoundary(8)]);

    const channels = r.rows.map((c) => {
      const rows = sparkRows.rows.filter((s) => s.channel_id === c.id);
      return Object.assign({}, c, { spark: bucketWeeks(rows, 8).map((w) => w.views) });
    });
    res.json({ channels });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/channels/:id', auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const ch = await db.query(
      `select c.*, coalesce(u.uploads_month, 0) as uploads_month, u.last_upload
       from channels c
       left join (
         select channel_id,
                sum(case when publish_at >= $3 then 1 else 0 end) as uploads_month,
                max(publish_at) as last_upload
         from uploads where channel_id = $1 group by channel_id
       ) u on u.channel_id = c.id
       where c.id = $1 and c.user_id = $2`, [id, req.userId, monthStartUTC()]);
    if (!ch.rows.length) return res.status(404).json({ error: 'Channel not found' });

    const weekRows = await db.query(
      'select publish_at, views from uploads where channel_id = $1 and publish_at >= $2',
      [id, weeksAgoBoundary(8)]);

    const uploads = await db.query(
      `select id, title, format, status, publish_at, views, likes, comments, saves, shares,
              watch_time_seconds, revenue_cents, video_url
       from uploads where channel_id = $1 order by coalesce(publish_at, created_at) desc limit 50`, [id]);

    const insights = await db.query(
      `select coalesce(sum(reach), 0) as reach, coalesce(sum(profile_views), 0) as profile_views,
              coalesce(sum(engagements), 0) as engagements, coalesce(sum(views), 0) as views,
              coalesce(sum(watch_time_seconds), 0) as watch_time_seconds, coalesce(sum(revenue_cents), 0) as revenue_cents
       from metrics_daily where channel_id = $1 and day >= $2`, [id, daysFromNow(-30).toISOString().slice(0, 10)]);

    res.json({
      channel: ch.rows[0],
      weekly: bucketWeeks(weekRows.rows, 8),
      uploads: uploads.rows,
      insights: insights.rows[0]
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/channels/:id', auth, async (req, res) => {
  try {
    const r = await db.query('delete from channels where id = $1 and user_id = $2 returning id', [Number(req.params.id), req.userId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Channel not found' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/channels/:id/sync', auth, async (req, res) => {
  try {
    const r = await db.query('select * from channels where id = $1 and user_id = $2', [Number(req.params.id), req.userId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Channel not found' });
    res.json(await syncChannel(r.rows[0]));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ------------------------------------------------------------------ calendar
router.get('/calendar', auth, async (req, res) => {
  try {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : new Date().toISOString().slice(0, 7);
    const from = month + '-01';
    const toDate = new Date(from + 'T00:00:00Z');
    toDate.setUTCMonth(toDate.getUTCMonth() + 1);
    const to = toDate.toISOString().slice(0, 10);

    const r = await db.query(
      `select u.id, u.title, u.format, u.status, u.publish_at, c.platform, c.name as channel
       from uploads u left join channels c on c.id = u.channel_id
       where u.user_id = $1 and u.publish_at >= $2 and u.publish_at < $3
       order by u.publish_at asc`, [req.userId, from, to]);

    const next = await db.query(
      `select u.id, u.title, u.format, u.status, u.publish_at, c.platform, c.name as channel
       from uploads u left join channels c on c.id = u.channel_id
       where u.user_id = $1 and u.publish_at >= $2 and u.publish_at <= $3
       order by u.publish_at asc`, [req.userId, new Date(), daysFromNow(7)]);

    res.json({ month, items: r.rows, next7: next.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ------------------------------------------------------------------ analytics
router.get('/analytics', auth, async (req, res) => {
  try {
    const uid = req.userId;
    const since30 = daysFromNow(-30);

    const k = await db.query(
      `select coalesce(sum(views), 0) as views, coalesce(sum(watch_time_seconds), 0) as watch,
              coalesce(sum(revenue_cents), 0) as revenue, count(*) as uploads
       from uploads where user_id = $1 and publish_at >= $2`, [uid, since30]);

    const weekRows = await db.query(
      'select publish_at, views from uploads where user_id = $1 and publish_at >= $2',
      [uid, weeksAgoBoundary(8)]);

    const byChannel = await db.query(
      `select c.id, c.name, c.platform, count(u.id) as uploads, coalesce(sum(u.views), 0) as views
       from channels c left join uploads u on u.channel_id = c.id and u.publish_at >= $2
       where c.user_id = $1 group by c.id order by uploads desc`, [uid, monthStartUTC()]);

    const top = await db.query(
      `select u.id, u.title, u.views, u.watch_time_seconds, u.revenue_cents, u.publish_at, c.name as channel, c.platform
       from uploads u left join channels c on c.id = u.channel_id
       where u.user_id = $1 and u.publish_at >= $2
       order by u.views desc limit 5`, [uid, since30]);

    const views = num(k.rows[0].views);
    const watch = num(k.rows[0].watch);
    res.json({
      kpi: {
        views30d: views,
        watchTimeSeconds: watch,
        avgViewDurationSeconds: views ? Math.round(watch / views) : 0,
        revenueCents: num(k.rows[0].revenue),
        uploads30d: num(k.rows[0].uploads)
      },
      weekly: bucketWeeks(weekRows.rows, 8),
      byChannel: byChannel.rows,
      topVideos: top.rows
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ------------------------------------------------------------------ sync trigger (external cron)
router.post('/sync', async (req, res) => {
  const key = req.headers['x-cron-secret'];
  if (!process.env.CRON_SECRET || key !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Bad cron secret' });
  }
  try {
    const first = await db.query('select id from users order by id limit 1');
    const uid = Number(req.query.user_id) || (first.rows[0] && first.rows[0].id);
    if (!uid) return res.json({ results: [] });
    res.json({ results: await syncUser(uid) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
