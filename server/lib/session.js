'use strict';
const crypto = require('crypto');

const COOKIE = 'cd_session';
const STATE_COOKIE = 'cd_state';
const MAX_AGE = 60 * 60 * 24 * 30; // 30 days

function secret() {
  const s = process.env.SESSION_SECRET || '';
  if (!s) throw new Error('SESSION_SECRET is not set');
  return s;
}

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  return body + '.' + mac;
}

function verify(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, mac] = parts;
  const expect = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p.exp && p.exp < Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch (e) {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  header.split(';').forEach(function (part) {
    const i = part.indexOf('=');
    if (i < 0) return;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function cookie(name, value, maxAge) {
  // Cross-site (frontend on another origin) needs SameSite=None + Secure.
  const sameSite = process.env.COOKIE_SAMESITE || 'Lax';
  const secure = process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : process.env.NODE_ENV === 'production';
  const bits = [name + '=' + encodeURIComponent(value), 'Path=/', 'HttpOnly', 'SameSite=' + sameSite, 'Max-Age=' + maxAge];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

function setSession(res, user) {
  const token = sign({ uid: user.id, exp: Math.floor(Date.now() / 1000) + MAX_AGE });
  res.setHeader('Set-Cookie', cookie(COOKIE, token, MAX_AGE));
}

function clearSession(res) {
  res.setHeader('Set-Cookie', cookie(COOKIE, '', 0));
}

function readSession(req) {
  const cookies = parseCookies(req);
  const payload = verify(cookies[COOKIE]);
  return payload && payload.uid ? payload : null;
}

function setState(res, value) {
  res.setHeader('Set-Cookie', cookie(STATE_COOKIE, value, 600));
}

function readState(req) {
  return parseCookies(req)[STATE_COOKIE] || null;
}

module.exports = { setSession, clearSession, readSession, setState, readState, sign, verify, parseCookies };
