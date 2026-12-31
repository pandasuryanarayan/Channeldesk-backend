'use strict';
require('dotenv').config();
const { syncAll } = require('./sync');
const { getPool } = require('./db');

(async function () {
  try {
    await syncAll();
    console.log('Sync finished.');
  } catch (e) {
    console.error('Sync failed: ' + e.message);
    process.exitCode = 1;
  }
  await getPool().end();
})();
