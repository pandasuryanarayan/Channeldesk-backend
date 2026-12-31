'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { getPool } = require('./db');

(async function () {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  await getPool().query(sql);
  console.log('Schema applied.');
  await getPool().end();
})().catch(function (e) {
  console.error('Migration failed: ' + e.message);
  process.exit(1);
});
