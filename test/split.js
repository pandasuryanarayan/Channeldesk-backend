'use strict';
// Split-origin check: the API runs on :3101 and the static frontend on :3200
// (a different origin), with config.js pointing at the API. Verifies CORS
// lets the pages load data and that nothing errors in the console.
const fs = require('fs');
const path = require('path');
const http = require('http');
const Module = require('module');
const puppeteer = require('puppeteer-core');

process.env.PORT = '3101';
process.env.SESSION_SECRET = 'test-secret';
process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
process.env.DATABASE_URL = 'postgres://test@localhost/test';
process.env.APP_URL = 'http://localhost:3101';
process.env.FRONTEND_URL = 'http://localhost:3200';
process.env.ALLOWED_ORIGINS = 'http://localhost:3200';
process.env.NODE_ENV = 'test';

const { newDb } = require('pg-mem');
const mem = newDb();
const pgAdapter = mem.adapters.createPg();
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'pg') return pgAdapter;
  return origLoad.apply(this, arguments);
};

const PUBLIC = process.env.CD_PUBLIC || path.join(__dirname, '..', 'public');
if (!fs.existsSync(PUBLIC)) { console.log('skip: set CD_PUBLIC to the channeldesk-web folder'); process.exit(0); }

(async function () {
  const pool = new pgAdapter.Pool();
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  await pool.query(`insert into users (id, google_sub, email, name) values (1, 'sub1', 'me@example.com', 'Suryanarayan')`);
  await pool.query(`insert into channels (id, user_id, platform, platform_id, name, handle, followers) values (1, 1, 'youtube', 'UC1', 'Code with Surya', '@codewithsurya', 12400)`);
  await pool.query(`insert into uploads (user_id, channel_id, title, format, status, publish_at, views)
                    values (1, 1, 'Argon2id in 10 minutes', 'video', 'published', now() - interval '2 days', 8412)`);
  await pool.end();

  const { sign } = require('../server/lib/session');
  const token = sign({ uid: 1, exp: Math.floor(Date.now() / 1000) + 3600 });
  require('../server/index.js');
  await new Promise((r) => setTimeout(r, 400));

  // static frontend on another origin
  const staticServer = http.createServer(function (req, res) {
    let url = req.url.split('?')[0];
    if (url === '/') url = '/index.html';
    if (url === '/config.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      return res.end("window.CD_CONFIG = { apiBase: 'http://localhost:3101' };");
    }
    const file = path.join(PUBLIC, url);
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) { res.writeHead(404); return res.end('nope'); }
    const ext = path.extname(file);
    const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => staticServer.listen(3200, r));

  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const errs = [];
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  await page.setCookie({ name: 'cd_session', value: token, domain: 'localhost', path: '/' });
  await page.goto('http://localhost:3200/', { waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 400));
  const kpi = await page.$eval('.kpi .val', (el) => el.textContent).catch(() => null);
  await page.screenshot({ path: '/scratch/work/shots/split-origin.png' });
  console.log('KPI from cross-origin API:', kpi);
  console.log(errs.length ? 'console errors: ' + errs.join(' | ') : 'no console errors');
  await browser.close();
  staticServer.close();
  process.exit(errs.length || !kpi ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
