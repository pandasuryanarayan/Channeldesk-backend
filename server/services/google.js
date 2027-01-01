'use strict';
const { updateChannel } = require('../store');
const { encrypt, decrypt } = require('../lib/crypto');

// Returns a valid Google access token for a channel, refreshing it when it is
// about to expire. The refresh token is stored encrypted in the channels row.
async function googleAccessToken(req, channel) {
  const exp = channel.token_expires_at ? new Date(channel.token_expires_at).getTime() : 0;
  if (channel.access_token && exp > Date.now() + 60 * 1000) {
    return decrypt(channel.access_token);
  }
  const refresh = decrypt(channel.refresh_token);
  if (!refresh) throw new Error('Channel ' + channel.id + ' has no refresh token — reconnect it');

  const body = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    client_secret: process.env.GOOGLE_CLIENT_SECRET,
    refresh_token: refresh,
    grant_type: 'refresh_token'
  });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body
  });
  const json = await res.json().catch(function () { return {}; });
  if (!res.ok) {
    throw new Error('Google token refresh failed (' + res.status + '): ' + (json.error_description || json.error || 'unknown'));
  }
  const expires = new Date(Date.now() + (json.expires_in || 3600) * 1000);
  await updateChannel(req, channel.id, { access_token: encrypt(json.access_token), token_expires_at: require('../ds').fmtDT(expires) });
  return json.access_token;
}

// fetch() wrapper that puts the bearer token on and throws with the API's own
// message when the response is not ok.
async function gfetch(url, token, options) {
  const opts = Object.assign({}, options || {});
  opts.headers = Object.assign({ Authorization: 'Bearer ' + token }, opts.headers || {});
  if (!opts.signal) opts.signal = AbortSignal.timeout(25000);
  const res = await fetch(url, opts);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
  if (!res.ok) {
    const message = (json.error && (json.error.message || json.error)) || text.slice(0, 300);
    const err = new Error('Google API ' + res.status + ': ' + message);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

module.exports = { googleAccessToken, gfetch };
