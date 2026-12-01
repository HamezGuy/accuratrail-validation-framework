'use strict';

const { createRequire, Module } = require('node:module');
const path = require('node:path');

async function probe(root) {
  const native = createRequire(path.join(root, 'package.json'));
  process.env.TS_NODE_PROJECT = path.join(root, 'tsconfig.json');
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'synthetic-cross-repository-qualification-only';
  native('ts-node/register/transpile-only');

  // Import the production registrations with outbound network and the native database disabled.
  const unexpected = () => { throw new Error('Cross-repository qualification attempted an external read'); };
  global.fetch = unexpected;
  const dbPath = native.resolve('./src/config/database.ts');
  const isolated = new Module(dbPath);
  isolated.exports = {
    pool: { query: unexpected, connect: unexpected, on() {} },
    query: unexpected, queryOne: unexpected, transaction: unexpected,
  };
  isolated.loaded = true;
  require.cache[dbPath] = isolated;

  const { INSPECTION_STORES } = native('./src/services/database/fda-inspection-export.service.ts');
  const { newDb } = native('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  const pool = new Pool();
  try {
    await pool.query(`
      CREATE TABLE acc_protocol_deviations (id integer, deviation_id integer, study_id integer);
      CREATE TABLE acc_deviation_action_events (id integer, deviation_id integer);
      CREATE TABLE acc_deviation_action_evidence (id integer, deviation_id integer);
      INSERT INTO acc_protocol_deviations VALUES (1,81,7),(2,82,8);
      INSERT INTO acc_deviation_action_events VALUES (1,81),(2,82);
      INSERT INTO acc_deviation_action_evidence VALUES (1,81),(2,82);
    `);
    const scoped = {};
    for (const table of ['acc_protocol_deviations', 'acc_deviation_action_events', 'acc_deviation_action_evidence']) {
      const store = INSPECTION_STORES.find(entry => entry.table === table);
      if (!store) throw new Error(`Missing native deviation export store ${table}`);
      const select = async (ids) => {
        const result = await pool.query(`SELECT t.id FROM ${table} t WHERE ${store.where} ORDER BY t.id`, [ids]);
        return result.rows.map(row => row.id);
      };
      scoped[table] = [await select([7]), await select([8]), await select([])];
    }
    const stores = INSPECTION_STORES.map(({ table, ta3, segmentedOnly }) => ({
      table, ta3: ta3 === true, segmentedOnly: segmentedOnly === true,
    }));
    return { stores, scoped };
  } finally {
    await pool.end();
  }
}

probe(process.argv[2]).then(report => {
  process.stdout.write('INSPECTION_PROBE ' + JSON.stringify(report) + '\n', () => process.exit(0));
}, error => {
  process.stderr.write(String(error.message) + '\n', () => process.exit(1));
});
