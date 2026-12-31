'use strict';
// In-memory smoke test: applies schema.sql to pg-mem, seeds a user with a
// channel and uploads, boots the real Express app and calls the API.
const fs = require('fs');
const path = require('path');
const Module = require('module');

process.env.PORT = '3100';
process.env.SESSION_SECRET = 'test-secret';
process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
process.env.DATABASE_URL = 'postgres://test@localhost/test';
process.env.APP_URL = 'http://localhost:3100';
process.env.NODE_ENV = 'test';
process.env.CRON_SECRET = 'cron-test';
process.env.ALLOWED_ORIGINS = 'https://app.example.com';
process.env.COOKIE_SAMESITE = 'None';
process.env.COOKIE_SECURE = 'true';

const { newDb, DataType } = require('pg-mem');
const mem = newDb();
const pgAdapter = mem.adapters.createPg();

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'pg') return pgAdapter;
  return origLoad.apply(this, arguments);
};

(async function () {
  const pool = new pgAdapter.Pool();
  const schema = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  await pool.query(schema);

  // seed
  await pool.query(`insert into users (id, google_sub, email, name) values (1, 'sub1', 'me@example.com', 'Suryanarayan')`);
  await pool.query(`insert into channels (id, user_id, platform, platform_id, name, handle, followers)
                    values (1, 1, 'youtube', 'UC123', 'Code with Surya', '@codewithsurya', 12400)`);
  await pool.query(`insert into uploads (user_id, channel_id, title, format, status, publish_at, views)
                    values (1, 1, 'Argon2id in 10 minutes', 'video', 'published', now() - interval '2 days', 8412),
                           (1, 1, 'RAG on a 40K laptop', 'video', 'scheduled', now() + interval '1 day', 0)`);
  await pool.end();

  // session cookie for user 1
  const { sign } = require('../server/lib/session');
  const token = sign({ uid: 1, exp: Math.floor(Date.now() / 1000) + 3600 });
  const cookie = 'cd_session=' + token;

  require('../server/index.js');
  await new Promise((r) => setTimeout(r, 400));

  const base = 'http://localhost:3100';
  const calls = [
    ['GET', '/api/me'],
    ['GET', '/api/overview'],
    ['GET', '/api/uploads'],
    ['GET', '/api/channels'],
    ['GET', '/api/channels/1'],
    ['GET', '/api/calendar'],
    ['GET', '/api/analytics']
  ];
  let failed = 0;
  for (const [method, url] of calls) {
    const res = await fetch(base + url, { headers: { cookie } });
    const text = await res.text();
    const ok = res.status === 200;
    if (!ok) failed++;
    console.log((ok ? 'OK   ' : 'FAIL ') + method + ' ' + url + ' -> ' + res.status + ' ' + text.slice(0, 160).replace(/\n/g, ' '));
  }

  // static pages (only when a public/ folder is next to the server)
  const pubDir = process.env.CD_PUBLIC || require('path').join(__dirname, '..', 'public');
  if (require('fs').existsSync(pubDir)) {
    for (const p of ['/', '/login.html', '/uploads.html', '/calendar.html', '/channels.html', '/analytics.html', '/connect.html', '/log-upload.html', '/channel.html', '/app.css', '/app.js']) {
      const res = await fetch(base + p);
      console.log((res.status === 200 ? 'OK   ' : 'FAIL ') + 'GET ' + p + ' -> ' + res.status + ' ' + (res.headers.get('content-type') || ''));
      if (res.status !== 200) failed++;
    }
  } else {
    console.log('skip  static page checks (no public/ folder — frontend lives in channeldesk-web)');
  }


  // write paths + auth
  async function call(method, url, body, headers) {
    const res = await fetch(base + url, {
      method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, json: await res.json().catch(function () { return {}; }) };
  }
  let r1 = await call('POST', '/api/uploads', { title: 'x' });
  console.log((r1.status === 401 ? 'OK   ' : 'FAIL ') + 'POST /api/uploads without cookie -> ' + r1.status);
  if (r1.status !== 401) failed++;

  let r2 = await call('POST', '/api/uploads', { title: 'New upload', channel_id: 1, format: 'video', status: 'scheduled', publish_at: new Date(Date.now() + 86400000).toISOString() }, { cookie });
  console.log((r2.status === 201 ? 'OK   ' : 'FAIL ') + 'POST /api/uploads -> ' + r2.status + ' id=' + (r2.json.upload && r2.json.upload.id));
  if (r2.status !== 201) failed++;

  let r3 = await call('PATCH', '/api/uploads/' + r2.json.upload.id, { title: 'Renamed' }, { cookie });
  console.log((r3.status === 200 && r3.json.upload.title === 'Renamed' ? 'OK   ' : 'FAIL ') + 'PATCH /api/uploads/:id -> ' + r3.status);
  if (r3.status !== 200) failed++;

  let r4 = await call('DELETE', '/api/uploads/' + r2.json.upload.id, null, { cookie });
  console.log((r4.status === 200 ? 'OK   ' : 'FAIL ') + 'DELETE /api/uploads/:id -> ' + r4.status);
  if (r4.status !== 200) failed++;

  let r5 = await call('POST', '/api/sync', null, {});
  console.log((r5.status === 401 ? 'OK   ' : 'FAIL ') + 'POST /api/sync without secret -> ' + r5.status);
  if (r5.status !== 401) failed++;


  // CORS: allowed origin gets the headers, a stranger does not
  let c1 = await fetch(base + '/api/overview', { headers: { cookie, origin: 'https://app.example.com' } });
  const okCors = c1.headers.get('access-control-allow-origin') === 'https://app.example.com' &&
                 c1.headers.get('access-control-allow-credentials') === 'true';
  console.log((okCors ? 'OK   ' : 'FAIL ') + 'CORS allowed origin -> ACAO=' + c1.headers.get('access-control-allow-origin') +
    ' ACAC=' + c1.headers.get('access-control-allow-credentials'));
  if (!okCors) failed++;

  let c2 = await fetch(base + '/api/overview', { headers: { cookie, origin: 'https://evil.example.com' } });
  const blocked = c2.headers.get('access-control-allow-origin') === null;
  console.log((blocked ? 'OK   ' : 'FAIL ') + 'CORS other origin -> ACAO=' + c2.headers.get('access-control-allow-origin'));
  if (!blocked) failed++;

  let c3 = await fetch(base + '/api/uploads', { method: 'OPTIONS', headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
  const pre = c3.status === 204 && c3.headers.get('access-control-allow-methods').includes('PATCH');
  console.log((pre ? 'OK   ' : 'FAIL ') + 'CORS preflight OPTIONS -> ' + c3.status + ' ' + c3.headers.get('access-control-allow-methods'));
  if (!pre) failed++;

  let captured = null;
  require('../server/lib/session').setSession({ setHeader: function (k, v) { captured = v; } }, { id: 1 });
  const cookieOk = !!captured && captured.includes('SameSite=None') && captured.includes('Secure') && captured.includes('HttpOnly');
  console.log((cookieOk ? 'OK   ' : 'FAIL ') + 'session cookie -> ' + captured);
  if (!cookieOk) failed++;

  console.log(failed ? 'FAILED: ' + failed : 'ALL PASSED');

  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
