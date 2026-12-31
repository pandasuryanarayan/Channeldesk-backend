'use strict';
const express = require('express');
const crypto = require('crypto');
const db = require('./db');
const { encrypt } = require('./lib/crypto');
const { setSession, clearSession, readSession, setState, readState } = require('./lib/session');

const router = express.Router();

function base() {
  return (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
}
// Where the browser lands after an OAuth round-trip — the frontend origin.
function front() {
  return (process.env.FRONTEND_URL || process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
}
function newState() {
  return crypto.randomBytes(16).toString('hex');
}
function requireUser(req, res, next) {
  const s = readSession(req);
  if (!s) return res.redirect(front() + '/login.html');
  req.userId = s.uid;
  next();
}
function stateOk(req) {
  return req.query.state && readState(req) === req.query.state;
}
function fail(res, message) {
  console.error('[oauth] ' + message);
  res.redirect(front() + '/connect.html?error=' + encodeURIComponent(message));
}

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
  return { ok: res.ok, status: res.status, json: json };
}

async function getJson(url) {
  const res = await fetch(url);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
  return { ok: res.ok, status: res.status, json: json };
}

// ================================================================== sign in
router.get('/auth/google', (req, res) => {
  const state = newState();
  setState(res, state);
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    redirect_uri: base() + '/auth/google/callback',
    response_type: 'code',
    scope: 'openid email profile',
    state: state,
    prompt: 'select_account'
  });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + p.toString());
});

router.get('/auth/google/callback', async (req, res) => {
  try {
    if (!stateOk(req)) return res.redirect(front() + '/login.html?error=state');
    const t = await postForm('https://oauth2.googleapis.com/token', {
      code: req.query.code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: base() + '/auth/google/callback',
      grant_type: 'authorization_code'
    });
    if (!t.ok) return res.redirect(front() + '/login.html?error=' + encodeURIComponent(t.json.error || 'token'));
    const ui = await getJson('https://www.googleapis.com/oauth2/v3/userinfo?access_token=' + encodeURIComponent(t.json.access_token));
    if (!ui.ok) return res.redirect(front() + '/login.html?error=userinfo');
    const u = ui.json;
    const r = await db.query(
      `insert into users (google_sub, email, name, avatar) values ($1, $2, $3, $4)
       on conflict (google_sub) do update set email = excluded.email, name = excluded.name, avatar = excluded.avatar
       returning id, email, name`, [u.sub, u.email, u.name || '', u.picture || null]);
    setSession(res, r.rows[0]);
    res.redirect(front() + '/');
  } catch (e) {
    console.error('[oauth] google login failed: ' + e.message);
    res.redirect(front() + '/login.html?error=server');
  }
});

router.get('/auth/logout', (req, res) => {
  clearSession(res);
  res.redirect(front() + '/login.html');
});

// ================================================================== connect: YouTube
router.get('/auth/connect/google', requireUser, (req, res) => {
  const state = newState();
  setState(res, state);
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    redirect_uri: base() + '/auth/connect/google/callback',
    response_type: 'code',
    scope: [
      'https://www.googleapis.com/auth/youtube.readonly',
      'https://www.googleapis.com/auth/yt-analytics.readonly',
      'https://www.googleapis.com/auth/yt-analytics-monetary.readonly'
    ].join(' '),
    access_type: 'offline',
    prompt: 'consent',
    state: state
  });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + p.toString());
});

router.get('/auth/connect/google/callback', requireUser, async (req, res) => {
  try {
    if (!stateOk(req)) return fail(res, 'state mismatch');
    const t = await postForm('https://oauth2.googleapis.com/token', {
      code: req.query.code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: base() + '/auth/connect/google/callback',
      grant_type: 'authorization_code'
    });
    if (!t.ok) return fail(res, 'Google token exchange failed: ' + (t.json.error || t.status));

    const ch = await getJson(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true' +
      '&access_token=' + encodeURIComponent(t.json.access_token));
    if (!ch.ok) return fail(res, 'YouTube channel lookup failed: ' + (ch.json.error && ch.json.error.message));
    const item = ch.json.items && ch.json.items[0];
    if (!item) return fail(res, 'No YouTube channel on that Google account');

    const expires = new Date(Date.now() + (t.json.expires_in || 3600) * 1000);
    await db.query(
      `insert into channels (user_id, platform, platform_id, name, handle, avatar, followers,
                             access_token, refresh_token, token_expires_at)
       values ($1, 'youtube', $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (user_id, platform, platform_id) do update set
         name = excluded.name, handle = excluded.handle, avatar = excluded.avatar, followers = excluded.followers,
         access_token = excluded.access_token,
         refresh_token = coalesce(excluded.refresh_token, channels.refresh_token),
         token_expires_at = excluded.token_expires_at, connected_at = now()`,
      [req.userId, item.id, item.snippet.title, item.snippet.customUrl || '',
       (item.snippet.thumbnails && item.snippet.thumbnails.default && item.snippet.thumbnails.default.url) || null,
       Number(item.statistics.subscriberCount || 0),
       encrypt(t.json.access_token), encrypt(t.json.refresh_token || null), expires]);
    res.redirect(front() + '/connect.html?connected=youtube');
  } catch (e) {
    fail(res, e.message);
  }
});

// ================================================================== connect: Facebook Page
router.get('/auth/connect/facebook', requireUser, (req, res) => {
  const state = newState();
  setState(res, state);
  const p = new URLSearchParams({
    client_id: process.env.META_APP_ID || '',
    redirect_uri: base() + '/auth/connect/facebook/callback',
    response_type: 'code',
    scope: 'pages_show_list,pages_read_engagement,read_insights',
    state: state
  });
  res.redirect('https://www.facebook.com/v21.0/dialog/oauth?' + p.toString());
});

router.get('/auth/connect/facebook/callback', requireUser, async (req, res) => {
  try {
    if (!stateOk(req)) return fail(res, 'state mismatch');
    const t = await getJson('https://graph.facebook.com/v21.0/oauth/access_token?' + new URLSearchParams({
      client_id: process.env.META_APP_ID || '',
      client_secret: process.env.META_APP_SECRET || '',
      redirect_uri: base() + '/auth/connect/facebook/callback',
      code: req.query.code
    }));
    if (!t.ok) return fail(res, 'Facebook token exchange failed: ' + (t.json.error && t.json.error.message));

    const pages = await getJson(
      'https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token,followers_count,link&access_token=' +
      encodeURIComponent(t.json.access_token));
    if (!pages.ok) return fail(res, 'Facebook pages lookup failed: ' + (pages.json.error && pages.json.error.message));

    let count = 0;
    for (const p of (pages.json.data || [])) {
      await db.query(
        `insert into channels (user_id, platform, platform_id, name, handle, followers, access_token)
         values ($1, 'facebook', $2, $3, $4, $5, $6)
         on conflict (user_id, platform, platform_id) do update set
           name = excluded.name, handle = excluded.handle, followers = excluded.followers,
           access_token = excluded.access_token, connected_at = now()`,
        [req.userId, p.id, p.name, p.link ? p.link.replace(/^https?:\/\//, '') : '',
         Number(p.followers_count || 0), encrypt(p.access_token)]);
      count++;
    }
    if (!count) return fail(res, 'No Facebook Page found for that account');
    res.redirect(front() + '/connect.html?connected=facebook');
  } catch (e) {
    fail(res, e.message);
  }
});

// ================================================================== connect: Instagram
router.get('/auth/connect/instagram', requireUser, (req, res) => {
  const state = newState();
  setState(res, state);
  const p = new URLSearchParams({
    client_id: process.env.INSTAGRAM_APP_ID || '',
    redirect_uri: base() + '/auth/connect/instagram/callback',
    response_type: 'code',
    scope: 'instagram_business_basic,instagram_business_manage_insights',
    state: state
  });
  res.redirect('https://www.instagram.com/oauth/authorize?' + p.toString());
});

router.get('/auth/connect/instagram/callback', requireUser, async (req, res) => {
  try {
    if (!stateOk(req)) return fail(res, 'state mismatch');
    const t = await postForm('https://api.instagram.com/oauth/access_token', {
      client_id: process.env.INSTAGRAM_APP_ID,
      client_secret: process.env.INSTAGRAM_APP_SECRET,
      grant_type: 'authorization_code',
      redirect_uri: base() + '/auth/connect/instagram/callback',
      code: req.query.code
    });
    if (!t.ok) return fail(res, 'Instagram token exchange failed: ' + (t.json.error_message || t.json.error || t.status));

    const shortToken = t.json.access_token;
    const long = await getJson('https://graph.instagram.com/access_token?' + new URLSearchParams({
      grant_type: 'ig_exchange_token',
      client_secret: process.env.INSTAGRAM_APP_SECRET || '',
      access_token: shortToken
    }));
    const token = long.ok ? long.json.access_token : shortToken;

    const me = await getJson(
      'https://graph.instagram.com/me?fields=id,username,name,profile_picture_url,followers_count&access_token=' +
      encodeURIComponent(token));
    if (!me.ok) return fail(res, 'Instagram profile lookup failed: ' + (me.json.error && me.json.error.message));

    await db.query(
      `insert into channels (user_id, platform, platform_id, name, handle, avatar, followers, access_token)
       values ($1, 'instagram', $2, $3, $4, $5, $6, $7)
       on conflict (user_id, platform, platform_id) do update set
         name = excluded.name, handle = excluded.handle, avatar = excluded.avatar,
         followers = excluded.followers, access_token = excluded.access_token, connected_at = now()`,
      [req.userId, me.json.id, me.json.name || me.json.username, '@' + me.json.username,
       me.json.profile_picture_url || null, Number(me.json.followers_count || 0), encrypt(token)]);
    res.redirect(front() + '/connect.html?connected=instagram');
  } catch (e) {
    fail(res, e.message);
  }
});

module.exports = router;
