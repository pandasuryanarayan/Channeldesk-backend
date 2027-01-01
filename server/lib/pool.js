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
          console.warn('[pool] item ' + idx + ' failed: ' + (e && e.message));
        }
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

module.exports = { pool };
