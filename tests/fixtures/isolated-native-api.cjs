'use strict';

const { createRequire, Module } = require('node:module');
const path = require('node:path');

function isolatedNativeApi(root) {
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
  return native;
}

module.exports = {isolatedNativeApi};
