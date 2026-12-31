'use strict';
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const api = require('./api');
const oauth = require('./oauth');
const { syncAll } = require('./sync');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));


// ---- CORS: the frontend is on its own origin (Slate / GitHub Pages) ----
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
app.use(function (req, res, next) {
  const origin = req.headers.origin;
  if (origin && ALLOWED.indexOf(origin) !== -1) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(oauth);
app.use('/api', api);
app.get('/healthz', (req, res) => res.json({ ok: true }));

// Cache hints for the static frontend: HTML is revalidated on every visit and
// version.json is never cached, so a deploy is picked up at once. Assets carry
// ?v=<build> so they can be cached hard.
app.use(function (req, res, next) {
  if (req.path === '/' || req.path.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  if (req.path === '/version.json') res.setHeader('Cache-Control', 'no-store');
  next();
});

// Optional: if a public/ folder sits next to server/, serve it from here
// (same-origin mode). In the split deployment the frontend is on Slate and
// this folder does not exist — everything is still reached through CORS.
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));
}

app.use(function (req, res) {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  const notFound = path.join(PUBLIC_DIR, '404.html');
  if (fs.existsSync(notFound)) return res.status(404).sendFile(notFound);
  res.status(404).json({ error: 'Not found' });
});

// Errors that escape a route must be visible in the log, not swallowed.
app.use(function (err, req, res, next) {
  console.error('[error] ' + req.method + ' ' + req.originalUrl + ' — ' + err.message);
  res.status(500).json({ error: err.message });
});

// AppSail hands the port in X_ZOHO_CATALYST_LISTEN_PORT; local dev uses PORT.
const PORT = Number(process.env.PORT || process.env.X_ZOHO_CATALYST_LISTEN_PORT) || 3000;
app.listen(PORT, function () {
  console.log('ChannelDesk listening on http://localhost:' + PORT);
});

// Optional in-process scheduler: one sync every 6 hours.
// Leave SYNC_ON_BOOT unset if an external cron calls POST /api/sync instead.
if (process.env.SYNC_ON_BOOT === 'true') {
  setInterval(function () {
    syncAll().catch(function (e) { console.error('[sync] ' + e.message); });
  }, 6 * 60 * 60 * 1000);
}
