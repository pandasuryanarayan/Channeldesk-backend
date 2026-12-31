'use strict';
const crypto = require('crypto');

// TOKEN_ENC_KEY: 32 bytes, hex or base64 (openssl rand -hex 32)
function key() {
  const raw = process.env.TOKEN_ENC_KEY || '';
  if (!raw) throw new Error('TOKEN_ENC_KEY is not set');
  let buf = null;
  const hex = Buffer.from(raw, 'hex');
  if (hex.length === 32) buf = hex;
  else {
    const b64 = Buffer.from(raw, 'base64');
    if (b64.length === 32) buf = b64;
  }
  if (!buf) throw new Error('TOKEN_ENC_KEY must be 32 bytes (hex or base64)');
  return buf;
}

function encrypt(text) {
  if (text === undefined || text === null) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decrypt(payload) {
  if (!payload) return null;
  const buf = Buffer.from(payload, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

module.exports = { encrypt, decrypt };
