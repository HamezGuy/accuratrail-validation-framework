'use strict';

// Run in the EDC checkout using its TypeScript loader. Only the database,
// SOAP boundary, logger and clock are replaced. EDC serializes every XML byte.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { mock } = require('node:test');
const fromEdc = Module.createRequire(path.join(process.cwd(), 'package.json'));
const fields = ['I_REPORT', 'I_INVESTIGATOR', 'I_SPONSOR'];
let followUp = false;
let releases = 0;

function replace(moduleName, exports) {
  const filename = fromEdc.resolve(moduleName);
  const entry = new Module(filename);
  Object.assign(entry, { filename, loaded: true, exports });
  require.cache[filename] = entry;
}

function snapshotRows(sql) {
  if (sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' || sql === 'COMMIT') return [];
  if (sql.trimStart().startsWith('SELECT study_id, name, oc_oid')) {
    return [{ studyId: 1, name: 'Synthetic PV exchange', ocOid: 'S_PV', uniqueIdentifier: 'PV01' }];
  }
  if (sql.includes('SELECT DISTINCT c.crf_id')) {
    return [{ crfId: 1, name: 'Safety follow-up', ocOid: 'F_PV', crfVersionId: 1, versionOid: 'F_PV_V1' }];
  }
  if (sql.includes('SELECT DISTINCT ig.item_group_id')) {
    return [{ itemGroupId: 1, name: 'Review', ocOid: 'IG_REVIEW', crfVersionId: 1 }];
  }
  if (sql.includes('SELECT DISTINCT ON (igm.crf_version_id, ig.oc_oid')) {
    return fields.map(itemOid => ({ crfVersionId: 1, groupOid: 'IG_REVIEW', groupName: 'Review',
      itemOid, itemName: itemOid, required: false, dataTypeCode: 'ST' }));
  }
  if (sql.includes('ss.oc_oid as subject_oid')) {
    return [
      ['Event A & follow-up', 'related', followUp ? 'possibly related' : 'pending'],
      ['Event B', 'unrelated', 'unlikely'],
    ].flatMap((values, index) => fields.map((itemOid, field) => ({
      subjectOid: 'SS_PV_01', label: 'Synthetic participant 01', eventOid: 'SE_SAFETY',
      sampleOrdinal: index + 1, crfVersionId: 1, eventCrfId: index + 10, formRepeatKey: 1,
      formOid: 'F_PV_V1', itemGroupOid: 'IG_REVIEW', itemOid, storedOrdinal: 1, value: values[field],
    })));
  }
  throw new Error('Unrecognized EDC synthetic snapshot query');
}

replace('./src/config/database.ts', { pool: { async connect() {
  return { query: async sql => ({ rows: snapshotRows(sql) }), release() { releases++; } };
} } });
replace('./src/config/logger.ts', { logger: { info() {}, debug() {}, warn() {}, error() {} } });
replace('./src/services/soap/soapClient.ts', { getSoapClient() { throw new Error('Unexpected SOAP call'); } });

async function exportSnapshots() {
  const { buildFullOdmExport } = fromEdc('./src/services/export/export.service.ts');
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-01T08:00:00Z') });
  for (const filename of ['initial.xml', 'follow-up.xml']) {
    const xml = await buildFullOdmExport({ studyOID: 'S_PV' }, 'synthetic-reviewer');
    fs.writeFileSync(path.join(process.argv[2], filename), Buffer.from(xml, 'utf8'), { flag: 'wx' });
    mock.timers.tick(86400000);
    followUp = true;
  }
  assert.equal(releases, 2);
}
exportSnapshots().catch(error => { console.error(error); process.exitCode = 1; });
