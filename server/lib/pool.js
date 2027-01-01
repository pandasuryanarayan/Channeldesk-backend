'use strict';
// Run async work over a list with bounded concurrency. One failing item never
// stops the rest — it is logged and its slot is left undefined.
async function pool(items, concurrency, worker) {
  const list = Array.from(items || []);
  const results = new Array(list.length);
  let next = 0;
  const runners = [];
  const n = Math.max(1, Math.min(concurrency || 4, list.length || 1));
  for (let i = 0; i < n; i++) {
    runners.push((async function () {
      for (;;) {
        const idx = next++;
        if (idx >= list.length) return;
        try {
          results[idx] = await worker(list[idx], idx);
        } catch (e) {
          let why;
          try { why = (e && (e.message || e.error || e.code)) || JSON.stringify(e) || String(e); } catch (x) { why = String(e); }
          console.warn('[pool] item ' + idx + ' failed: ' + why + (e && e.stack ? ' | ' + String(e.stack).split('\n').slice(0, 3).join(' ~ ') : ''));
        }
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

module.exports = { pool };
