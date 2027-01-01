'use strict';
// Background sync queue.
//
// A sync (posts, per-post insights, comments) takes longer than the Catalyst gateway
// lets a single request stay open, so the API only enqueues a job and returns; a
// worker inside this process drains the queue and records the outcome on the job row.
// The client polls the job row for status.
const ds = require('./ds');
const { syncChannel } = require('./sync');

let ctx = null;      // an Express req, used to initialise the Catalyst SDK in the worker

// Several channels can sync at the same time — the work is network-bound.
const MAX_CONCURRENT = 3;
let running = 0;
const inFlight = new Set();

function setContext(req) {
  if (req) ctx = req;
}

function hasContext() { return !!ctx; }

async function activeJobFor(channelId) {
  const rows = await ds.select(ctx, 'SELECT * FROM jobs WHERE channel_id = ' + channelId + ' LIMIT 20');
  return rows.filter(function (r) { return r.status === 'queued' || r.status === 'running'; })[0] || null;
}

// Queue a sync for one channel. If one is already waiting/running, reuse it.
async function enqueue(userId, channelId) {
  if (!ctx) throw new Error('jobs: no request context yet');
  const existing = await activeJobFor(channelId);
  if (existing) return { id: String(existing.ROWID), status: existing.status, channel_id: String(channelId) };
  const row = await ds.table(ctx, 'jobs').insertRow({
    user_id: String(userId), channel_id: String(channelId), status: 'queued',
    created_at: ds.fmtDT(new Date())
  });
  return { id: String(row.ROWID), status: 'queued', channel_id: String(channelId) };
}

async function getJob(userId, id) {
  const rows = await ds.select(ctx, 'SELECT * FROM jobs WHERE ROWID = ' + id + ' AND user_id = ' + userId + ' LIMIT 1');
  if (!rows.length) return null;
  const j = rows[0];
  return {
    id: String(j.ROWID), channel_id: String(j.channel_id), status: j.status,
    error: j.error || null, created_at: ds.parseDT(j.created_at),
    started_at: ds.parseDT(j.started_at), finished_at: ds.parseDT(j.finished_at)
  };
}

// Run one job to completion and record the outcome on its row.
async function runJob(job) {
  const id = String(job.ROWID);
  try {
    await ds.table(ctx, 'jobs').updateRow({
      ROWID: id, status: 'running', started_at: ds.fmtDT(new Date())
    });
    let error = null;
    try {
      const chRows = await ds.select(ctx, 'SELECT * FROM channels WHERE ROWID = ' + job.channel_id);
      if (!chRows.length) throw new Error('Channel not found');
      const res = await syncChannel(ctx, chRows[0]);
      if (res && res.ok === false) error = res.error || 'sync failed';
    } catch (e) {
      error = e.message || String(e);
    }
    await ds.table(ctx, 'jobs').updateRow({
      ROWID: id,
      status: error ? 'failed' : 'done',
      error: error ? String(error).slice(0, 250) : null,
      finished_at: ds.fmtDT(new Date())
    });
  } catch (e) {
    console.error('[jobs] run ' + id + ' failed: ' + (e && e.message));
  } finally {
    inFlight.delete(id);
    running--;
  }
}

// Worker tick: start queued jobs while there is a free slot.
async function processNext() {
  if (!ctx || running >= MAX_CONCURRENT) return;
  try {
    const rows = await ds.select(ctx, "SELECT * FROM jobs WHERE status = 'queued' LIMIT 5");
    for (const job of rows) {
      if (running >= MAX_CONCURRENT) break;
      const id = String(job.ROWID);
      if (inFlight.has(id)) continue;
      inFlight.add(id);
      running++;
      runJob(job);            // not awaited — several run side by side
    }
  } catch (e) {
    console.error('[jobs] ' + e.message);
  }
}

// A job that has been "running" for more than 10 minutes was cut off (instance restart).
async function failStale() {
  if (!ctx) return;
  try {
    const rows = await ds.select(ctx, "SELECT * FROM jobs WHERE status = 'running' LIMIT 20");
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const j of rows) {
      const started = ds.parseDT(j.started_at);
      if (started && started.getTime() < cutoff) {
        await ds.table(ctx, 'jobs').updateRow({
          ROWID: String(j.ROWID), status: 'failed', error: 'sync timed out', finished_at: ds.fmtDT(new Date())
        });
      }
    }
  } catch (e) { /* best effort */ }
}

function start() {
  setInterval(function () { processNext(); }, 1000);
  setInterval(function () { failStale(); }, 60000);
}

module.exports = { setContext, hasContext, enqueue, getJob, processNext, start };
