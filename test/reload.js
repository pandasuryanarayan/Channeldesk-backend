'use strict';
// Build check: when version.json carries a newer build id than the page's own,
// the page reloads once with ?v=<build> so the browser fetches the new files.
const fs = require('fs');
const path = require('path');
const Module = require('module');
const http = require('http');
const puppeteer = require('puppeteer-core');

process.env.PORT = '3102';
process.env.SESSION_SECRET = 'test-secret';
process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
process.env.DATABASE_URL = 'postgres://test@localhost/test';
process.env.APP_URL = 'http://localhost:3102';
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
const vfile = path.join(PUBLIC, 'version.json');

(async function () {
  const pool = new pgAdapter.Pool();
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  await pool.query(`insert into users (id, google_sub, email, name) values (1, 'sub1', 'me@example.com', 'Surya')`);
  await pool.end();

  const { sign } = require('../server/lib/session');
  const token = sign({ uid: 1, exp: Math.floor(Date.now() / 1000) + 3600 });
  require('../server/index.js');
  await new Promise((r) => setTimeout(r, 400));

  // static frontend on its own origin, with config.js pointing at the API
  const staticServer = http.createServer(function (req, res) {
    let url = req.url.split('?')[0];
    if (url === '/') url = '/index.html';
    if (url === '/config.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      return res.end("window.CD_CONFIG = { apiBase: 'http://localhost:3102' };");
    }
    const file = path.join(PUBLIC, url);
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) { res.writeHead(404); return res.end('nope'); }
    const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.json': 'application/json' }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((res2) => staticServer.listen(3200, res2));

  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 800 });
  await page.setCookie({ name: 'cd_session', value: token, domain: 'localhost', path: '/' });
  await page.goto('http://localhost:3200/', { waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 500));
  console.log('url before deploy:', page.url());

  // simulate a new deploy
  const original = fs.readFileSync(vfile, 'utf8');
  const v = JSON.parse(original);
  v.build = 'TESTBUILD-9999';
  fs.writeFileSync(vfile, JSON.stringify(v, null, 2));

  await page.reload({ waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 800));
  const after = page.url();
  console.log('url after deploy: ', after);
  const ok = after.includes('v=TESTBUILD-9999');
  console.log(ok ? 'OK   page reloaded with the new build id' : 'FAIL page did not reload to the new build');

  fs.writeFileSync(vfile, original);
  await browser.close();
  staticServer.close();
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
