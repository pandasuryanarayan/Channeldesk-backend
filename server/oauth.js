'use strict';
const express = require('express');
const crypto = require('crypto');
const ds = require('./ds');
const jobs = require('./jobs');
const { encrypt } = require('./lib/crypto');
const { setSession, clearSession, readSession, setState, readState } = require('./lib/session');

const router = express.Router();

// After a channel is connected, pull its uploads and analytics in the background
// so the dashboard has data as soon as the user lands on it.
function kickSync(req, platform, platformId) {
  const where = "user_id = " + req.userId + " AND platform = '" + ds.esc(platform) + "'" +
    (platformId ? " AND platform_id = '" + ds.esc(platformId) + "'" : '');
  jobs.setContext(req);
  ds.select(req, 'SELECT ROWID, user_id FROM channels WHERE ' + where + ' LIMIT 20')
    .then(function (rows) {
      rows.forEach(function (row) {
        jobs.enqueue(row.user_id, String(row.ROWID))
          .catch(function (e) { console.error('[connect] enqueue failed: ' + e.message); });
      });
    })
    .catch(function (e) { console.error('[connect] sync lookup failed: ' + e.message); });
}

// Insert or update a channel row for this user (Data Store has no unique keys).
async function upsertChannel(req, uid, f) {
  const where = "user_id = " + uid + " AND platform = '" + ds.esc(f.platform) + "' AND platform_id = '" + ds.esc(f.platform_id) + "'";
  const rows = await ds.select(req, 'SELECT ROWID FROM channels WHERE ' + where + ' LIMIT 5');
  const row = Object.assign({ user_id: String(uid) }, f, { connected_at: ds.fmtDT(new Date()) });
  let saved;
  if (rows.length) {
    row.ROWID = String(rows[0].ROWID);
    saved = await ds.table(req, 'channels').updateRow(row);
  } else {
    saved = await ds.table(req, 'channels').insertRow(row);
  }
  // a double-click on Connect could leave a second row for the same account —
  // remove any extras so the same video is never stored twice
  const all = await ds.select(req, 'SELECT ROWID FROM channels WHERE ' + where + ' LIMIT 10');
  for (const r of all) {
    if (String(r.ROWID) !== String(saved.ROWID)) await ds.table(req, 'channels').deleteRow(String(r.ROWID));
  }
  return saved;
}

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
    const existing = await ds.select(req,
      "SELECT ROWID FROM users WHERE google_sub = '" + ds.esc(u.sub) + "' LIMIT 1");
    let user;
    if (existing.length) {
      user = { id: existing[0].ROWID, email: u.email, name: u.name || '' };
      await ds.table(req, 'users').updateRow({ ROWID: String(user.id), email: u.email, name: u.name || '', avatar: u.picture || null });
    } else {
      const row = await ds.table(req, 'users').insertRow({
        google_sub: u.sub, email: u.email, name: u.name || '', avatar: u.picture || null,
        created_at: ds.fmtDT(new Date())
      });
      user = { id: row.ROWID, email: u.email, name: u.name || '' };
    }
    setSession(res, user);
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
      'https://www.googleapis.com/auth/youtube.force-ssl',
      'https://www.googleapis.com/auth/adsense.readonly',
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
    const ytRow = {
      platform: 'youtube', platform_id: item.id, name: item.snippet.title,
      handle: item.snippet.customUrl || '',
      avatar: (item.snippet.thumbnails && item.snippet.thumbnails.default && item.snippet.thumbnails.default.url) || null,
      followers: Number(item.statistics.subscriberCount || 0),
      access_token: encrypt(t.json.access_token),
      token_expires_at: ds.fmtDT(expires)
    };
    if (t.json.refresh_token) ytRow.refresh_token = encrypt(t.json.refresh_token);
    await upsertChannel(req, req.userId, ytRow);
    kickSync(req, 'youtube', item.id);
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
    scope: 'pages_show_list,pages_read_engagement,read_insights,business_management,pages_read_user_content',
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

    const fbToken = t.json.access_token;
    const pageMap = new Map();

    try {
      const perms = await getJson('https://graph.facebook.com/v21.0/me/permissions?access_token=' + encodeURIComponent(fbToken));
      if (perms.ok) console.log('[fb] perms ' + JSON.stringify((perms.json.data || []).map(function (p) { return p.permission + ':' + p.status; })));
    } catch (e) { /* diagnostics only */ }

    const pages = await getJson(
      'https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token,followers_count,link&limit=100&access_token=' +
      encodeURIComponent(fbToken));
    if (!pages.ok) return fail(res, 'Facebook pages lookup failed: ' + (pages.json.error && pages.json.error.message));
    console.log('[fb] accounts n=' + ((pages.json.data || []).length) + ' ' + JSON.stringify((pages.json.data || []).map(function (p) { return { id: p.id, name: p.name, tok: !!p.access_token }; })));
    for (const p of (pages.json.data || [])) if (p.access_token) pageMap.set(p.id, p);

    // Pages that belong to a Business portfolio are often missing from /me/accounts
    try {
      const biz = await getJson(
        'https://graph.facebook.com/v21.0/me/businesses?limit=50&fields=id,name,' +
        'owned_pages{id,name,access_token,followers_count,link},client_pages{id,name,access_token,followers_count,link}' +
        '&access_token=' + encodeURIComponent(fbToken));
      console.log('[fb] businesses ok=' + biz.ok + ' n=' + ((biz.json.data || []).length) + ' err=' + JSON.stringify(biz.json.error || null));
      if (biz.ok) {
        for (const b of (biz.json.data || [])) {
          for (const key of ['owned_pages', 'client_pages']) {
            const arr = (b[key] && b[key].data) || [];
            for (const p of arr) if (p && p.access_token) pageMap.set(p.id, p);
          }
        }
      }
    } catch (e) { /* business_management not granted — /me/accounts is all we get */ }

    let count = 0;
    for (const p of pageMap.values()) {
      await upsertChannel(req, req.userId, {
        platform: 'facebook', platform_id: p.id, name: p.name,
        handle: p.link ? p.link.replace(/^https?:\/\//, '') : '',
        followers: Number(p.followers_count || 0), access_token: encrypt(p.access_token)
      });
      count++;
    }
    if (!count) return fail(res, 'No Facebook Page found — your account must administer a Page (or own it in a Business portfolio), and the Page permissions must be granted');
    kickSync(req, 'facebook');
    res.redirect(front() + '/connect.html?connected=facebook');
  } catch (e) {
    fail(res, e.message);
  }
});

// ================================================================== connect: Instagram
// Unified login (Facebook Login for Business with an Instagram configuration):
// the dialog takes config_id instead of scope.
router.get('/auth/connect/instagram', requireUser, (req, res) => {
  const state = newState();
  setState(res, state);
  const p = new URLSearchParams({
    client_id: process.env.META_APP_ID || '',
    config_id: process.env.INSTAGRAM_CONFIG_ID || '',
    redirect_uri: base() + '/auth/connect/instagram/callback',
    response_type: 'code',
    override_default_response_type: 'true',
    state: state
  });
  res.redirect('https://www.facebook.com/v21.0/dialog/oauth?' + p.toString());
});

router.get('/auth/connect/instagram/callback', requireUser, async (req, res) => {
  try {
    if (!stateOk(req)) return fail(res, 'state mismatch');
    const t = await getJson('https://graph.facebook.com/v21.0/oauth/access_token?' + new URLSearchParams({
      client_id: process.env.META_APP_ID || '',
      client_secret: process.env.META_APP_SECRET || '',
      redirect_uri: base() + '/auth/connect/instagram/callback',
      code: req.query.code
    }));
    if (!t.ok) return fail(res, 'Instagram token exchange failed: ' + ((t.json.error && t.json.error.message) || t.status));

    const token = t.json.access_token;
    const IG = 'instagram_business_account{id,username,name,profile_picture_url,followers_count,media_count,biography,website}';
    const pageMap = new Map();

    // the Instagram professional account is linked to a Facebook Page
    const accs = await getJson(
      'https://graph.facebook.com/v21.0/me/accounts?limit=100&fields=id,name,' + IG +
      '&access_token=' + encodeURIComponent(token));
    if (!accs.ok) return fail(res, 'Instagram account lookup failed: ' + (accs.json.error && accs.json.error.message));
    for (const page of (accs.json.data || [])) pageMap.set(page.id, page);
    console.log('[ig] accounts pages=' + ((accs.json.data || []).length) + ' withIg=' + ((accs.json.data || []).filter(function (p) { return p.instagram_business_account && p.instagram_business_account.id; }).length));

    // Pages owned by a Business portfolio are often missing from /me/accounts
    try {
      const biz = await getJson(
        'https://graph.facebook.com/v21.0/me/businesses?limit=50&fields=id,name,' +
        'owned_pages{id,name,' + IG + '},client_pages{id,name,' + IG + '}' +
        '&access_token=' + encodeURIComponent(token));
      console.log('[ig] businesses ok=' + biz.ok + ' n=' + ((biz.json.data || []).length) + ' err=' + JSON.stringify((biz.json.error && biz.json.error.message) || null));
      if (biz.ok) {
        for (const b of (biz.json.data || [])) {
          for (const key of ['owned_pages', 'client_pages']) {
            for (const page of (((b[key] && b[key].data) || []))) pageMap.set(page.id, page);
          }
        }
      }
    } catch (e) { /* business_management not granted */ }

    let count = 0;
    const seen = new Set();
    for (const page of pageMap.values()) {
      const ig = page.instagram_business_account;
      if (!ig || !ig.id) continue;
      seen.add(String(ig.id));
      await upsertChannel(req, req.userId, {
        platform: 'instagram', platform_id: ig.id,
        name: ig.name || ig.username, handle: '@' + ig.username,
        avatar_url: ig.profile_picture_url || null, followers: Number(ig.followers_count || 0),
        description: ig.biography || null, website: ig.website || null,
        access_token: encrypt(token)
      });
      count++;
    }

    // Unified login also lets the client share Instagram accounts that have no
    // Facebook Page at all — those come back from /me/assigned_instagram_accounts.
    try {
      const asg = await getJson(
        'https://graph.facebook.com/v21.0/me/assigned_instagram_accounts?fields=id,username&limit=100' +
        '&access_token=' + encodeURIComponent(token));
      console.log('[ig] assigned ok=' + asg.ok + ' n=' + (((asg.json && asg.json.data) || []).length) +
        ' err=' + JSON.stringify((asg.json && asg.json.error && asg.json.error.message) || null));
      for (const a of ((asg.ok && asg.json && asg.json.data) || [])) {
        if (!a.id || seen.has(String(a.id))) continue;
        seen.add(String(a.id));
        let ig = { id: a.id, username: a.username };
        try {
          const pr = await getJson('https://graph.facebook.com/v21.0/' + a.id +
            '?fields=username,name,profile_picture_url,followers_count,media_count,biography,website' +
            '&access_token=' + encodeURIComponent(token));
          if (pr.ok && pr.json && pr.json.id) ig = pr.json;
        } catch (e) { /* keep the id + username from the list */ }
        await upsertChannel(req, req.userId, {
          platform: 'instagram', platform_id: String(a.id),
          name: ig.name || ig.username, handle: ig.username ? '@' + ig.username : null,
          avatar_url: ig.profile_picture_url || null, followers: Number(ig.followers_count || 0),
          description: ig.biography || null, website: ig.website || null,
          video_count: Number(ig.media_count || 0),
          access_token: encrypt(token)
        });
        count++;
      }
    } catch (e) { console.warn('[ig] assigned accounts lookup failed: ' + e.message); }

    if (!count) return fail(res, 'No Instagram professional account found on that account — share an Instagram account (or connect a Page that has one) and try again');
    kickSync(req, 'instagram');
    res.redirect(front() + '/connect.html?connected=instagram');
  } catch (e) {
    fail(res, e.message);
  }
});


// ================================================================== connect: Instagram via Instagram Login
// Second Instagram path: Business Login for Instagram. It works without a Facebook
// Page (the account only has to be a professional one), uses its own app id/secret
// (Instagram App ID/Secret from App Dashboard → Instagram → API setup with
// Instagram login) and its own host (graph.instagram.com).
const IG_LOGIN_SCOPES = 'instagram_business_basic,instagram_business_manage_insights,instagram_business_manage_comments';

router.get('/auth/connect/instagram-login', requireUser, (req, res) => {
  const state = newState();
  setState(res, state);
  const p = new URLSearchParams({
    client_id: process.env.INSTAGRAM_APP_ID || '',
    redirect_uri: base() + '/auth/connect/instagram-login/callback',
    response_type: 'code',
    scope: IG_LOGIN_SCOPES,
    state: state
  });
  res.redirect('https://www.instagram.com/oauth/authorize?' + p.toString());
});

router.get('/auth/connect/instagram-login/callback', requireUser, async (req, res) => {
  try {
    if (!stateOk(req)) return fail(res, 'state mismatch');
    if (req.query.error) {
      return fail(res, 'Instagram: ' + (req.query.error_description || req.query.error));
    }
    const code = String(req.query.code || '').replace(/#_$/, '');
    if (!code) return fail(res, 'Instagram did not return a code');

    // 1) code -> short-lived Instagram user token
    const t0 = await postForm('https://api.instagram.com/oauth/access_token', {
      client_id: process.env.INSTAGRAM_APP_ID || '',
      client_secret: process.env.INSTAGRAM_APP_SECRET || '',
      grant_type: 'authorization_code',
      redirect_uri: base() + '/auth/connect/instagram-login/callback',
      code: code
    });
    const j0 = t0.json || {};
    const shortToken = j0.access_token || (j0.data && j0.data[0] && j0.data[0].access_token) || null;
    if (!t0.ok || !shortToken) {
      return fail(res, 'Instagram token exchange failed: ' + (j0.error_message || (j0.error && j0.error.message) || t0.status));
    }

    // 2) short-lived -> long-lived (60 days)
    let token = shortToken;
    try {
      const lr = await getJson('https://graph.instagram.com/access_token?' + new URLSearchParams({
        grant_type: 'ig_exchange_token',
        client_secret: process.env.INSTAGRAM_APP_SECRET || '',
        access_token: shortToken
      }));
      if (lr.ok && lr.json && lr.json.access_token) token = lr.json.access_token;
    } catch (e) { console.warn('[ig-login] long-lived token exchange failed: ' + e.message); }

    // 3) profile
    const meR = await getJson('https://graph.instagram.com/v21.0/me?fields=id,username,name,profile_picture_url,' +
      'followers_count,follows_count,media_count,biography,website&access_token=' + encodeURIComponent(token));
    if (!meR.ok || !meR.json || !meR.json.id) {
      return fail(res, 'Instagram profile lookup failed: ' + ((meR.json && meR.json.error && meR.json.error.message) || meR.status));
    }
    const ig = meR.json;

    await upsertChannel(req, req.userId, {
      platform: 'instagram', platform_id: String(ig.id),
      name: ig.name || ig.username, handle: '@' + ig.username,
      avatar_url: ig.profile_picture_url || null,
      followers: Number(ig.followers_count || 0),
      description: ig.biography || null, website: ig.website || null,
      video_count: Number(ig.media_count || 0),
      access_token: encrypt(token),
      auth_type: 'instagram_login'
    });
    kickSync(req, 'instagram', String(ig.id));
    res.redirect(front() + '/connect.html?connected=instagram');
  } catch (e) {
    fail(res, e.message);
  }
});

module.exports = router;
