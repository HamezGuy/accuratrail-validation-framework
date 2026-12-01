import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  loadEvidence, saveEvidence, manualResult, captureWithExpectedStatus, captureWithValidator, registryCounts, registryCountsText, setEvidenceMarking,
  appendCaseJournal, caseJournalPath, recoverFromJournal, recoverJournaledCategories, REGISTRY_CASE_ID, RUN_INTERRUPTED, type EvidenceResult,
} from '../runners/evidence-capture';
import { createPackage, sealPackage, verifyPackage, SYNTHETIC_ROOT_MARKER } from '../runners/evidence-package';
import { currentReleaseIdentity, releaseIdentityFromInputs, setReleaseIdentity } from '../runners/release-identity';
import { IQ_CASE_IDS, run as runIq } from '../runners/iq-runner';
import { OQ_CASE_IDS, OQ_NOT_AUTOMATED, oqSuiteOf } from '../config/oq-case-registry';
import { commitCheckout, temporaryCheckout } from './generated-documents';
import { loadRunnerEvidence, tryLoadEvidence } from '../generators/helpers/evidence-linker';
import { generate as generateExecutionRecords } from '../generators/20-test-execution-records';
import { generate as generateValidationSummary } from '../generators/12-validation-summary';
import { generate as generateUrs } from '../generators/03-user-requirements-spec';
import { generate as generateFrs } from '../generators/04-functional-requirements-spec';
import { generate as generateRiskAssessment } from '../generators/05-risk-assessment';
import { generate as generateTraceability } from '../generators/06-traceability-matrix';
import { generate as generateOqProtocol } from '../generators/08-oq-protocol';
import { generate as generateHipaa } from '../generators/14-hipaa-assessment';
import { generate as generateRegulatoryMap } from '../generators/18-regulatory-requirements-map';
import { generate as generateCsaAssurance } from '../generators/19-csa-feature-assurance';
import { generate as generateDesignSpec } from '../generators/21-design-specification';
import { SYSTEM_INFO } from '../config/system-info';
import { login, optionalQualificationCredentials, qualificationCredentials } from '../runners/auth';
import { pqCredentials, run as runPq } from '../runners/pq-runner';
import { run as runOq } from '../runners/oq-runner';
import { run as runPerformance } from '../runners/performance-runner';
import { run as runSecurity } from '../runners/security-runner';

function workspace(t: { after(callback: () => void): void }): string {
  const root = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(root, 'accura-evidence-contract-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), root);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function result(overrides: Partial<EvidenceResult> = {}): EvidenceResult {
  return {
    testCaseId: 'OQ-001', timestamp: '2026-09-21T00:00:00Z', endpoint: '/synthetic',
    method: 'GET', responseStatus: 200, responseBody: { zero: 0, empty: '', nil: null, no: false },
    passed: true, notes: 'Offline synthetic evidence', ...overrides,
  };
}

test('all evidence readers use the saved pass/fail records without losing metadata', t => {
  const directory = workspace(t);
  const records = [result(), result({ testCaseId: 'OQ-002', passed: false, notes: 'Synthetic failure' })];
  saveEvidence(directory, 'oq', records);
  assert.deepEqual(loadEvidence(directory, 'oq'), records);
  assert.deepEqual(tryLoadEvidence(directory, 'oq'), { total: 2, pass: 1, fail: 1 });
  assert.deepEqual(loadRunnerEvidence(directory).get('OQ-001'), records[0]);
  assert.deepEqual(tryLoadEvidence(directory, 'iq'), { total: 0, pass: 0, fail: 0 });
  generateExecutionRecords(directory, directory);
});

test('denied or failed backup and login observations cannot pass recovery or authenticated latency checks',async t=>{
  const {run:recover}=await import('../runners/dr-runner');
  const {run:performance}=await import('../runners/performance-runner');
  const dir=workspace(t);
  const initial=globalThis.fetch;
  const user=process.env.OQ_USERNAME,password=process.env.OQ_PASSWORD;
  t.after(()=>{
    globalThis.fetch=initial;
    if (user===undefined) delete process.env.OQ_USERNAME; else process.env.OQ_USERNAME=user;
    if (password===undefined) delete process.env.OQ_PASSWORD; else process.env.OQ_PASSWORD=password;
  });
  process.env.OQ_USERNAME='fixture-operator'; process.env.OQ_PASSWORD='fixture-only';
  for (const status of [401,403,500]) {
    globalThis.fetch=async()=>Response.json({success:false},{status});
    const rows=await recover(workspace(t),'https://fixture.invalid',dir);
    assert.equal(rows.find(r=>r.testCaseId==='DR-001')?.passed,false);
    assert.equal(rows.find(r=>r.testCaseId==='DR-002')?.method,'MANUAL');
  }
  globalThis.fetch=async()=>Response.json({success:false},{status:401});
  const latency=await performance(dir,'http://127.0.0.1:9');
  assert.equal(latency.find(r=>r.testCaseId==='PERF-002')?.passed,false);
});

test('registry cases are counted apart from bookkeeping rows, and the category totals keep every row (IR-416)', t => {
  const directory = workspace(t);
  const rows = [
    result(), result({ testCaseId: 'OQ-206', passed: false, notes: 'Synthetic failure' }),
    result({ testCaseId: 'OQ-AUTH' }), result({ testCaseId: 'OQ-NATIVE-FIXTURE', passed: false, notes: 'Synthetic setup failure' }),
    result({ testCaseId: 'OQ-RUN-LOGOUT' }),
  ];
  assert.deepEqual(registryCounts(rows), { cases: 2, passed: 1, failed: 1, bookkeeping: 3, bookkeepingNotPassed: 1 });
  assert.equal(registryCountsText(registryCounts(rows)),
    '1 of 2 registry cases passed; 3 bookkeeping rows (setup, sessions, cleanup, import steps), 1 not passed');
  for (const id of ['IQ-001', 'PQT-005', 'SEC-010', 'PERF-003']) assert.ok(REGISTRY_CASE_ID.test(id), id);
  for (const id of ['PQ-LOGOUT', 'BENCHMARK-RECONSTRUCTION', 'P13-HTTP-protocol', 'OQ-0011']) assert.ok(!REGISTRY_CASE_ID.test(id), id);
  saveEvidence(directory, 'oq', rows);
  saveEvidence(directory, 'pq', [result({ testCaseId: 'PQ-001' }), result({ testCaseId: 'PQ-LOGOUT' })]);
  // The summary's totals are unchanged: every row.
  const summary = JSON.parse(fs.readFileSync(path.join(directory, 'evidence', 'oq', 'oq-summary.json'), 'utf8'));
  assert.deepEqual([summary.total, summary.passed, summary.failed], [5, 3, 2]);
  assert.match(fs.readFileSync(path.join(directory, 'evidence', 'oq', 'oq-execution-report.md'), 'utf8'),
    /\| Registry Cases \| 1 of 2 registry cases passed; 3 bookkeeping rows \(setup, sessions, cleanup, import steps\), 1 not passed \|/);
  generateValidationSummary(directory, directory);
  const vsr = fs.readFileSync(path.join(directory, '12-validation-summary.md'), 'utf8');
  assert.match(vsr, /\| OQ \| 244 \| 2 \| 1 \| 1 \| 242 \| 3 \|/);
  assert.match(vsr, /\| PQ \| 41 \| 1 \| 1 \| 0 \| 40 \| 1 \|/);
  assert.match(vsr, /3 of 321 required IQ\/OQ\/PQ cases recorded, 2 runner passes/);
  generateExecutionRecords(directory, directory);
  const records = fs.readFileSync(path.join(directory, '20-test-execution-records.md'), 'utf8');
  assert.match(records, /\| Operational Qualification \(OQ\) \| 5 \| 3 \| 2 \| 0 \| 2 of 244 required cases recorded/);
  assert.match(records, /- \*\*Test Execution Date:\*\* 2026-09-21T00:00:00\.000Z \(UTC, from the record timestamps\)\n/);
});

test('the execution report states when it was saved and when the cases ran, from the record times (IR-585)', t => {
  const directory = workspace(t);
  saveEvidence(directory, 'oq', [result({ timestamp: '2026-09-21T00:05:00Z' }), result({ testCaseId: 'OQ-002' })]);
  const report = fs.readFileSync(path.join(directory, 'evidence', 'oq', 'oq-execution-report.md'), 'utf8');
  const summary = JSON.parse(fs.readFileSync(path.join(directory, 'evidence', 'oq', 'oq-summary.json'), 'utf8'));
  assert.ok(report.includes(`| Saved At | ${summary.executedAt} |`), report.slice(0, 600));
  assert.ok(report.includes('| Cases Executed | 2026-09-21T00:00:00.000Z to 2026-09-21T00:05:00.000Z (UTC, from the record timestamps) |'));
  assert.doesNotMatch(report, /Executed At/);
});

for (const [label, payload] of Object.entries({
  'malformed JSON': '{',
  'wrong envelope': '{}',
  'string verdict': JSON.stringify([result({ passed: 'false' as any })]),
  'missing verdict': JSON.stringify([{ testCaseId: 'OQ-001' }]),
  'duplicate result': JSON.stringify([result(), result()]),
})) {
  test(`every report refuses ${label} instead of reporting a pass or missing evidence`, t => {
    const directory = workspace(t), evidenceDir = path.join(directory, 'evidence', 'oq');
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'oq-results.json'), payload);
    for (const read of [
      () => loadEvidence(directory, 'oq'),
      () => loadRunnerEvidence(directory),
      () => tryLoadEvidence(directory, 'oq'),
      () => generateExecutionRecords(directory, directory),
    ]) assert.throws(read, /Invalid evidence/);
  });
}

test('retention redacts credentials in every exchange without changing the live response or revision token', t => {
  const directory = workspace(t);
  const original = result({
    requestBody: { password: 'synthetic-password', signature: { signaturePassword: 'synthetic-signature' } },
    requestHeaders: { Authorization: 'Bearer synthetic-access', 'X-Request-ID': 'request-1' },
    responseHeaders: { 'set-cookie': 'synthetic-cookie', 'content-type': 'application/json' },
    responseBody: { accessToken: 'synthetic-access', revisionToken: 'revision-1', data: [{ refreshToken: 'synthetic-refresh', value: 0 }] },
    relatedEvidence: [result({ testCaseId: 'OQ-001-read', requestHeaders: { authorization: 'Bearer nested-access' } })],
  });
  saveEvidence(directory, 'oq', [original]);
  assert.equal((original.requestBody as any).password, 'synthetic-password');
  const saved = loadEvidence(directory, 'oq')[0];
  assert.equal((saved.responseBody as any).revisionToken, 'revision-1');
  assert.equal((saved.responseBody as any).data[0].value, 0);
  for (const file of fs.readdirSync(path.join(directory, 'evidence', 'oq'))) {
    const content = fs.readFileSync(path.join(directory, 'evidence', 'oq', file), 'utf8');
    for (const secret of ['synthetic-password', 'synthetic-signature', 'synthetic-access', 'synthetic-cookie', 'synthetic-refresh', 'nested-access']) {
      assert.equal(content.includes(secret), false, `${file} retained ${secret}`);
    }
  }
});

test('duplicate IDs and path-like IDs cannot overwrite evidence files', t => {
  const directory = workspace(t);
  assert.throws(() => saveEvidence(directory, 'oq', [result(), result()]), /duplicate/);
  assert.throws(() => saveEvidence(directory, 'oq', [result({ testCaseId: '../escape' })]), /malformed/);
  assert.throws(() => saveEvidence(directory, 'oq', [result({ method: 'MANUAL', passed: true })]), /manual/);
});

test('login rejects a successful HTTP response without a usable session token', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ accessToken: '' }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }));
  const outcome = await login('https://qualification.invalid', 'synthetic-user', 'synthetic-password');
  assert.equal(outcome.session, null);
  assert.equal(outcome.evidence.passed, false);
  assert.equal(JSON.stringify(outcome.evidence).includes('synthetic-password'), false);
});

test('login preserves nested principal metadata and never invents an organization', async t => {
  let payload: unknown = {
    success: true,
    data: { accessToken: 'synthetic-access', user: { userId: 17 }, organizations: [{ organizationId: 23 }] },
  };
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(payload), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }));
  const authenticate = () => login('https://qualification.invalid', 'synthetic-user', 'synthetic-password');
  assert.deepEqual((await authenticate()).session, { token: 'synthetic-access', userId: 17, orgId: 23 });
  payload = { accessToken: 'synthetic-access' };
  assert.deepEqual((await authenticate()).session, { token: 'synthetic-access', userId: null, orgId: null });
  payload = { success: false, accessToken: 'synthetic-access' };
  const rejected = await authenticate();
  assert.equal(rejected.session, null);
  assert.equal(rejected.evidence.passed, false);
});

test('a successful status with an unreadable body remains failed evidence in every wrapper', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{broken', {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }));
  const opts = { testCaseId: 'OQ-001', method: 'GET', url: '/synthetic', baseUrl: 'https://qualification.invalid' };
  const expected = await captureWithExpectedStatus(opts, 200);
  const validated = await captureWithValidator(opts, () => {
    assert.fail('A malformed response must not be reclassified by the validator');
  });
  for (const captured of [expected, validated]) {
    assert.equal(captured.responseStatus, 200);
    assert.equal(captured.passed, false);
    assert.equal(typeof captured.captureError, 'string');
    assert.match(captured.notes, /Request failed/);
  }
});

test('network and validator failures cannot become passing qualification records', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async (): Promise<Response> => { throw new Error('offline network failure'); });
  const opts = { testCaseId: 'OQ-001', method: 'GET', url: '/synthetic', baseUrl: 'https://qualification.invalid' };
  assert.equal((await captureWithExpectedStatus(opts, 0)).passed, false);
  assert.equal((await captureWithValidator(opts, () => ({ passed: true, notes: 'must not run' }))).passed, false);
  fetchMock.mock.mockImplementation(async () => new Response('{}', {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }));
  const invalid = await captureWithValidator(opts, () => { throw new Error('invalid response shape'); });
  assert.equal(invalid.passed, false);
  assert.match(invalid.notes, /Validation failed/);
  const directory = workspace(t);
  assert.throws(() => saveEvidence(directory, 'oq', [{ ...invalid, passed: true }]), /capture failure/);
});

test('automatic PQ corrections cannot satisfy manual backup, recovery or regulatory mappings', async t => {
  const directory = workspace(t);
  saveEvidence(directory, 'pq', [result({ testCaseId: 'PQ-021' }), result({ testCaseId: 'PQ-022' })]);
  const { generate: traceability } = await import('../generators/06-traceability-matrix');
  const { generate: protocol } = await import('../generators/09-pq-protocol');
  const { generate: summary } = await import('../generators/12-validation-summary');
  traceability(directory, directory); protocol(directory, directory); summary(directory, directory);
  const trace = fs.readFileSync(path.join(directory, '06-traceability-matrix.md'), 'utf8');
  for (const title of ['Backup process (AES-256)', 'Archive/retrieval process', 'Records retrievable for retention period']) {
    const row = trace.split('\n').find(line => line.includes(title));
    assert.ok(row, title); assert.match(row, /PQM-02[12]/); assert.match(row, /Pending/); assert.doesNotMatch(row, /\bPASS\b/);
  }
  const content = fs.readFileSync(path.join(directory, '09-pq-protocol.md'), 'utf8');
  assert.match(content, /PQM-022/); assert.match(content, /does not satisfy a same-numbered manual case/);
  const vsr = fs.readFileSync(path.join(directory, '12-validation-summary.md'), 'utf8');
  const row = vsr.split('\n').find(line => line.includes('11.10(c)') && line.includes('Record protection'));
  assert.ok(row); assert.match(row, /Pending/); assert.doesNotMatch(row, /\bPASS\b/);
});

test('the regulatory map reports evidence-derived verification and never concludes compliance or risk acceptance', t => {
  const directory = workspace(t);
  saveEvidence(directory, 'pq', ['PQ-028', 'PQ-029', 'PQ-039'].map(id => result({ testCaseId: id })));
  saveEvidence(directory, 'oq', [result({ testCaseId: 'OQ-048' }), result({ testCaseId: 'OQ-067' }), result({ testCaseId: 'OQ-042' })]);
  generateRegulatoryMap(directory, directory);
  const map = fs.readFileSync(path.join(directory, '18-regulatory-requirements-map.md'), 'utf8');
  const block = (id: string) => { const start = map.indexOf(`## ${id} —`); assert.ok(start >= 0, id); return map.slice(start, map.indexOf('\n---', start)); };
  assert.match(block('§11.70'), /\*\*Verification in this record:\*\* Incomplete .*Release identity missing/);
  assert.match(block('§11.70'), /\*\*Mapped cases:\*\* PQ-029, PQ-039, OQ-042/);
  assert.match(block('§11.10(a)'), /\*\*Verification in this record:\*\* Pending — no executed case verifies this section/);
  assert.match(block('§11.30'), /Not verified by this record — no executed runner case is mapped/);
  assert.doesNotMatch(map, /Compliance Status:|\*\*Compliant:\*\*|demonstrates compliance|Assessment Confidence Level/);
  assert.doesNotMatch(map, /\| Compliant \||OQ-069 through OQ-074|OQ-087 through OQ-090/);
  assert.match(map, /\*\*Compliance determination:\*\* none is made by this generated document/);
  assert.doesNotMatch(map, /\| Yes(?: — with monitoring)? \|/);
  assert.equal((map.match(/Pending risk-owner approval/g) ?? []).length, 8);
});

test('validation summary sections cite only cases that verify them and never conclude compliance', async t => {
  const directory = workspace(t);
  saveEvidence(directory, 'pq', ['PQ-028', 'PQ-029', 'PQ-039'].map(id => result({ testCaseId: id })));
  saveEvidence(directory, 'oq', [result({ testCaseId: 'OQ-048' }), result({ testCaseId: 'OQ-067' }), result({ testCaseId: 'OQ-042', passed: false, notes: 'Synthetic audit manifestation differs' }),
    { ...manualResult('OQ-007', 'Synthetic manual fingerprint readback is outstanding') }, result({ testCaseId: 'OQ-005' }), result({ testCaseId: 'OQ-038' })]);
  const { generate: summary } = await import('../generators/12-validation-summary');
  summary(directory, directory);
  const vsr = fs.readFileSync(path.join(directory, '12-validation-summary.md'), 'utf8');
  const row = (key: string, title: string) => { const line = vsr.split('\n').find(l => l.includes(key) && l.includes(title)); assert.ok(line, key); return line!; };
  assert.match(row('11.50', 'Signature manifestations'), /Incomplete .*Release identity missing/);
  assert.match(row('11.70', 'Signature/record linking'), /FAIL \(OQ-042\)/);
  assert.match(row('11.10(h)', 'Device checks'), /Manual verification pending \(OQ-007\)/);
  // A passing case that does not test idle logoff cannot make that safeguard pass.
  assert.match(row('164.312(a)(2)(iii)', 'Automatic logoff'), /Pending — no executed case verifies this section/);
  assert.match(row('11.10(j)', 'Documentation accountability'), /Pending/);
  assert.match(row('164.312(d)', 'Person or entity authentication'), /Pending — mapped cases not executed/);
  assert.match(vsr, /PASS means every mapped case passed in this run and is not a compliance determination/);
});

// ── Truthful CSA/URS reporting and the multi-device session policy ──

const OBSERVED_ORIGIN = 'http://qualification.invalid:3100';

/** A fabricated passing row whose endpoint carries a known origin. */
function observed(testCaseId: string, overrides: Partial<EvidenceResult> = {}): EvidenceResult {
  return result({ testCaseId, endpoint: `${OBSERVED_ORIGIN}/api/synthetic/${testCaseId}`, ...overrides });
}

function csaRecord(directory: string): string {
  generateCsaAssurance(directory, directory);
  return fs.readFileSync(path.join(directory, '19-csa-feature-assurance.md'), 'utf8');
}

function featureRecord(content: string, featureId: string): string {
  const start = content.indexOf(`\n## ${featureId}:`);
  assert.ok(start >= 0, `${featureId} section`);
  const end = content.indexOf('\n## ', start + 1);
  return content.slice(start, end < 0 ? undefined : end);
}

function subsection(record: string, heading: string): string {
  const start = record.indexOf(`### ${heading}`);
  assert.ok(start >= 0, heading);
  const end = record.indexOf('\n### ', start + 1);
  return record.slice(start, end < 0 ? undefined : end);
}

function tableRow(text: string, firstCell: string): string {
  const line = text.split('\n').find(candidate => candidate.startsWith(`| ${firstCell} |`));
  assert.ok(line, firstCell);
  return line;
}

function caseRow(record: string, testCaseId: string): string {
  const line = record.split('\n').find(candidate => candidate.includes(` | ${testCaseId} | `));
  assert.ok(line, testCaseId);
  return line;
}

function assertNoInventedRecordFacts(content: string): void {
  assert.doesNotMatch(content, /Validation Team/);
  assert.equal(content.includes(SYSTEM_INFO.environments.production.apiUrl), false, 'production URL is never an observed environment');
  assert.doesNotMatch(content, /No issues found/i);
  assert.doesNotMatch(content, /exploratory testing and manual verification/i);
  assert.doesNotMatch(content, /^The .+ feature is acceptable for its intended use/m);
}

test('CSA records without retained evidence state no conclusion and invent no tester, date, environment or approval', t => {
  const content = csaRecord(workspace(t));
  assertNoInventedRecordFacts(content);
  assert.doesNotMatch(content, /acceptable for its intended use/);
  const authentication = featureRecord(content, 'FEAT-001');
  assert.match(subsection(authentication, 'Conclusion'), /Not executed — no conclusion/);
  assert.match(subsection(authentication, 'Issues Found'), /Not assessed: no retained evidence/);
  assert.match(tableRow(authentication, 'Tested By'), /Not recorded in retained evidence/);
  assert.match(tableRow(authentication, 'Test Date'), /Not executed/);
  assert.match(tableRow(authentication, 'Test Environment'), /Not recorded/);
  assert.match(tableRow(authentication, 'Approved By'), /\| Recorded in the eTMF with the package approval/);
  assert.match(tableRow(authentication, 'Approval Date'), /\| Recorded in the eTMF \|/);
  assert.doesNotMatch(content, /_{3,}/, 'no blank signature line');
  const undocumented = featureRecord(content, 'FEAT-060');
  assert.match(subsection(undocumented, 'Conclusion'), /No assurance conclusion/);
  assert.match(subsection(undocumented, 'Issues Found'), /Not assessed: no retained evidence/);
  // OQ-071 (password history) and OQ-072 (independent sessions) are mapped only
  // to the controls they test, and without evidence they are not executed.
  assert.match(caseRow(featureRecord(content, 'FEAT-003'), 'OQ-071'), /Not executed — no retained evidence/);
  assert.match(caseRow(featureRecord(content, 'FEAT-005'), 'OQ-072'), /Not executed — no retained evidence/);
  // Where the original plan cited them for hash provenance, the activity stays a gap.
  const misplanned = content.split('\n').filter(line => /OQ-07[12], planned here/.test(line));
  assert.equal(misplanned.length, 2);
  for (const line of misplanned) assert.match(line, /Gap — no executed case mapped; not qualified/);
  assert.doesNotMatch(content, /\| OQ-07[3-5] \|/, 'an unimplemented case is never a mapped test');
});

test('CSA conclusion for fully passing mapped evidence cites the observed run without establishing approval', t => {
  const directory = workspace(t);
  saveEvidence(directory, 'oq', [
    observed('OQ-032', { timestamp: '2026-09-21T10:00:00.000Z', testDescription: 'Observed synthetic audit CSV comparison' }),
    observed('OQ-193', { timestamp: '2026-09-22T09:30:00.000Z' }),
  ]);
  const content = csaRecord(directory);
  assertNoInventedRecordFacts(content);
  const exported = featureRecord(content, 'FEAT-013');
  const conclusion = subsection(exported, 'Conclusion');
  assert.match(conclusion, /All 2 mapped checks passed in the retained run/);
  assert.match(conclusion, /supports, but does not by itself establish/);
  assert.match(conclusion, /signature block/);
  assert.match(conclusion, /1 planned activity has no executed case mapped/);
  assert.match(subsection(exported, 'Issues Found'), /No failures were recorded/);
  assert.match(caseRow(exported, 'OQ-032'), /Observed synthetic audit CSV comparison/);
  assert.match(caseRow(exported, 'OQ-032'), /✅ Pass/);
  assert.match(caseRow(exported, 'OQ-193'), /Not recorded in retained evidence/);
  assert.match(tableRow(exported, 'Test Date'), /2026-09-21 to 2026-09-22/);
  assert.match(tableRow(exported, 'Test Environment'), /Observed endpoint origin: http:\/\/qualification\.invalid:3100/);
  assert.match(tableRow(exported, 'Tested By'), /Not recorded in retained evidence/);
});

test('the CSA records and the execution records name the executor the run recorded, or say it is not recorded (IR-090)', t => {
  const named = workspace(t);
  t.after(() => setEvidenceMarking(undefined));
  setEvidenceMarking({ synthetic: true, retained: true, executor: 'Synthetic Tester' });
  saveEvidence(named, 'oq', [observed('OQ-032'), observed('OQ-193')]);
  setEvidenceMarking(undefined);
  assert.match(tableRow(featureRecord(csaRecord(named), 'FEAT-013'), 'Tested By'), /\| Synthetic Tester \(attribution only, not a signature\) \|/);
  generateExecutionRecords(named, named);
  const records = fs.readFileSync(path.join(named, '20-test-execution-records.md'), 'utf8');
  assert.match(records, /- \*\*Executed By:\*\* Synthetic Tester\n/);
  assert.match(records, /\| Executed By \| Synthetic Tester \(attribution only, not a signature\) \|\n/);

  const unnamed = workspace(t);
  saveEvidence(unnamed, 'oq', [observed('OQ-032')]);
  assert.match(csaRecord(unnamed), /Tested By is the person the run's --executor named on each record/);
  generateExecutionRecords(unnamed, unnamed);
  const plain = fs.readFileSync(path.join(unnamed, '20-test-execution-records.md'), 'utf8');
  assert.match(plain, /- \*\*Executed By:\*\* not recorded\n/);
  assert.match(plain, /\| Executed By \| not recorded \|\n/);
  generateRegulatoryMap(unnamed, unnamed);
  const map = fs.readFileSync(path.join(unnamed, '18-regulatory-requirements-map.md'), 'utf8');
  assert.match(map, /\| Tester identity \| The person who ran the CLI \(--executor\), on every record as executedBy and in the package manifest as executor/);
});

test('a failed mapped check makes the feature not acceptable and lists the retained failure', t => {
  const directory = workspace(t);
  saveEvidence(directory, 'pq', [observed('PQ-030'), observed('PQ-031', { passed: false, notes: 'Synthetic frozen-form write was accepted' }), observed('PQ-032')]);
  saveEvidence(directory, 'oq', [observed('OQ-055')]);
  const freeze = featureRecord(csaRecord(directory), 'FEAT-050');
  assert.match(subsection(freeze, 'Conclusion'), /Not acceptable/);
  assert.match(subsection(freeze, 'Conclusion'), /PQ-031/);
  assert.doesNotMatch(subsection(freeze, 'Conclusion'), /supports, but does not/);
  assert.match(subsection(freeze, 'Issues Found'), /PQ-031.*Synthetic frozen-form write was accepted/);
  assert.match(caseRow(freeze, 'PQ-031'), /❌ Fail/);
});

test('partial and manual mapped evidence leave the feature without an assurance conclusion', t => {
  const directory = workspace(t);
  saveEvidence(directory, 'pq', [observed('PQ-033'), observed('PQ-034')]);
  saveEvidence(directory, 'oq', [
    ...['OQ-010', 'OQ-021', 'OQ-022', 'OQ-062', 'OQ-072', 'OQ-087', 'OQ-094'].map(id => observed(id)),
    manualResult('OQ-007', 'Synthetic manual fingerprint readback is outstanding'),
  ]);
  const content = csaRecord(directory);
  const lock = featureRecord(content, 'FEAT-051');
  assert.match(subsection(lock, 'Conclusion'), /Incomplete — no conclusion/);
  assert.match(subsection(lock, 'Conclusion'), /OQ-053/);
  assert.doesNotMatch(subsection(lock, 'Conclusion'), /supports, but does not/);
  assert.match(caseRow(lock, 'OQ-053'), /Not executed — no retained evidence/);
  const session = featureRecord(content, 'FEAT-005');
  assert.match(subsection(session, 'Conclusion'), /Manual verification pending/);
  assert.doesNotMatch(subsection(session, 'Conclusion'), /supports, but does not/);
  assert.match(caseRow(session, 'OQ-007'), /Manual verification pending/);
  assert.doesNotMatch(caseRow(session, 'OQ-007'), /Pass/);
  assert.match(tableRow(session, 'Test Environment'), /Observed endpoint origin: http:\/\/qualification\.invalid:3100/);
});

test('passing evidence for unmapped or previously mis-cited case IDs does not count toward a feature', t => {
  const directory = workspace(t);
  saveEvidence(directory, 'oq', ['OQ-071', 'OQ-072', 'OQ-073', 'OQ-074', 'OQ-079', 'OQ-080', 'OQ-081', 'OQ-082',
    'OQ-097', 'OQ-098', 'OQ-099', 'OQ-100'].map(id => observed(id)));
  const content = csaRecord(directory);
  assertNoInventedRecordFacts(content);
  assert.match(subsection(featureRecord(content, 'FEAT-033'), 'Conclusion'), /No assurance conclusion/);
  const reauthentication = featureRecord(content, 'FEAT-022');
  assert.match(subsection(reauthentication, 'Conclusion'), /Not executed — no conclusion/);
  for (const id of ['OQ-079', 'OQ-080', 'OQ-081', 'OQ-082']) assert.equal(reauthentication.includes(id), false, id);
  const linking = featureRecord(content, 'FEAT-023');
  assert.match(subsection(linking, 'Conclusion'), /Not executed — no conclusion/);
  assert.doesNotMatch(linking, /✅ Pass/);
});

test('every generated session statement keeps independent multi-device sessions and the separate URS-010 binding gap', t => {
  const directory = workspace(t);
  const generators: Array<[string, (outputDir: string, workspaceRoot: string) => void]> = [
    ['03-user-requirements-spec', generateUrs], ['04-functional-requirements-spec', generateFrs],
    ['05-risk-assessment', generateRiskAssessment], ['06-traceability-matrix', generateTraceability],
    ['08-oq-protocol', generateOqProtocol], ['14-hipaa-assessment', generateHipaa],
    ['18-regulatory-requirements-map', generateRegulatoryMap], ['19-csa-feature-assurance', generateCsaAssurance],
    ['21-design-specification', generateDesignSpec],
  ];
  const documents = new Map<string, string>();
  for (const [name, generate] of generators) {
    generate(directory, directory);
    documents.set(name, fs.readFileSync(path.join(directory, `${name}.md`), 'utf8'));
  }
  for (const [name, content] of documents) {
    for (const contradiction of [/blocked on new login/i, /new login invalidates/i, /only (?:the )?latest session/i,
      /old session (?:is )?(?:blocked|invalidated)/i, /prevent concurrent sessions/i, /prior[- ]session/i, /single[- ]session/i]) {
      assert.doesNotMatch(content, contradiction, `${name}: ${contradiction}`);
    }
    assert.match(content, /a new login does not end other sessions/i, name);
  }
  const urs = documents.get('03-user-requirements-spec')!;
  assert.match(tableRow(urs, 'URS-011'), /simultaneous independent sessions/i);
  assert.match(tableRow(urs, 'URS-011'), /verified independently/i);
  assert.match(tableRow(urs, 'URS-010'), /UNRESOLVED/);
  assert.match(tableRow(urs, 'URS-010'), /not enforced device binding/i);
  const frs = documents.get('04-functional-requirements-spec')!;
  assert.match(tableRow(frs, 'FRS-005'), /\| URS-010 \|/);
  assert.match(tableRow(frs, 'FRS-015'), /\| URS-011 \|/);
  assert.match(tableRow(frs, 'FRS-015'), /OQ-094/);
  const session = featureRecord(documents.get('19-csa-feature-assurance')!, 'FEAT-005');
  const binding = session.split('\n').find(line => line.startsWith('| ') && line.includes('URS-010'));
  assert.ok(binding, 'FEAT-005 keeps the URS-010 binding gap');
  assert.match(binding, /Gap — no executed case mapped; not qualified/);
  assert.match(caseRow(session, 'OQ-094'), /Not executed — no retained evidence/);
});

test('the URS is a specification: planned verification cites actual cases and explicit gaps, never invented history', t => {
  const directory = workspace(t);
  generateUrs(directory, directory);
  const urs = fs.readFileSync(path.join(directory, '03-user-requirements-spec.md'), 'utf8');
  assert.doesNotMatch(urs, /Verified through/);
  assert.match(urs, /Planned Verification/);
  assert.match(urs, /Gap — no executed case mapped/);
  assert.match(urs, /OQ-009 — Synthetic fixture only: up to seven wrong-password logins/);
  assert.doesNotMatch(urs, /OQ-006 \(lockout/);
  assert.doesNotMatch(urs, /2025-06-15|Approved for validation|QA Lead, Project Manager|System Architect/);
  assert.match(urs, /records no approvals/);
  assert.match(urs, /kept by document control/);
});

test('PQ refuses to run without explicitly configured operator credentials', async t => {
  const names = ['OQ_USERNAME', 'OQ_PASSWORD', 'PQ_USERNAME', 'PQ_PASSWORD'];
  const saved = new Map(names.map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const name of names) delete process.env[name];
  assert.throws(() => pqCredentials(), /PQ_USERNAME.*PQ_PASSWORD/);
  process.env.PQ_USERNAME = 'synthetic-pq-operator';
  assert.throws(() => pqCredentials(), (error: unknown) => error instanceof Error
    && /PQ_PASSWORD/.test(error.message) && !/PQ_USERNAME/.test(error.message));
  process.env.PQ_PASSWORD = 'synthetic-pq-secret';
  assert.deepEqual(pqCredentials(), { username: 'synthetic-pq-operator', password: 'synthetic-pq-secret' });
  process.env.OQ_USERNAME = 'synthetic-oq-operator';
  process.env.OQ_PASSWORD = 'synthetic-oq-secret';
  assert.deepEqual(pqCredentials(), { username: 'synthetic-oq-operator', password: 'synthetic-oq-secret' });
  for (const name of names) delete process.env[name];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (): Promise<Response> => {
    throw new Error('PQ must not contact the API without configured credentials');
  });
  await assert.rejects(runPq(workspace(t), 'https://qualification.invalid'), /PQ_USERNAME/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('no runner has a built-in operator: credentials come only from the environment', async t => {
  const names = ['OQ_USERNAME', 'OQ_PASSWORD', 'PQ_USERNAME', 'PQ_PASSWORD'];
  const saved = new Map(names.map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const name of names) delete process.env[name];
  assert.throws(() => qualificationCredentials(), /Qualification operator credentials are not configured: set OQ_USERNAME and OQ_PASSWORD/);
  // Runners whose other checks run unauthenticated (DR, security) open no session.
  assert.equal(optionalQualificationCredentials(), null);
  process.env.OQ_USERNAME = 'synthetic-oq-operator';
  for (const lookup of [qualificationCredentials, optionalQualificationCredentials]) {
    assert.throws(() => lookup(), (error: unknown) => error instanceof Error
      && /OQ_PASSWORD/.test(error.message) && !/OQ_USERNAME/.test(error.message));
  }
  process.env.OQ_PASSWORD = 'synthetic-oq-secret';
  const configured = { username: 'synthetic-oq-operator', password: 'synthetic-oq-secret' };
  assert.deepEqual(qualificationCredentials(), configured);
  assert.deepEqual(optionalQualificationCredentials(), configured);
  assert.deepEqual(qualificationCredentials({ username: 'runner-variable', password: 'runner-secret' }), configured);
  for (const name of names) delete process.env[name];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (): Promise<Response> => {
    throw new Error('A runner must not contact the API without configured credentials');
  });
  await assert.rejects(runOq(workspace(t), 'https://qualification.invalid'), /OQ_USERNAME and OQ_PASSWORD/);
  // The performance runner refuses a nonlocal target before it reads credentials, so it is asked locally here.
  await assert.rejects(runPerformance(workspace(t), 'http://127.0.0.1:9'), /OQ_USERNAME and OQ_PASSWORD/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('the security and performance runners refuse a nonlocal target without --allow-production-qualification, as OQ and PQ do', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async (): Promise<Response> => {
    throw new Error('A refused runner must not contact the target');
  });
  for (const run of [runSecurity, runPerformance]) {
    for (const target of ['https://qualification.invalid', 'https://staging.accuratrials.com']) {
      await assert.rejects(run(workspace(t), target), /^Error: Nonlocal qualification requires explicit --allow-production-qualification\.$/);
      await assert.rejects(run(workspace(t), target, undefined, ['--allow-production-target']), /requires explicit --allow-production-qualification/);
    }
  }
  assert.equal(fetchMock.mock.callCount(), 0);
  const names = ['OQ_USERNAME', 'OQ_PASSWORD'] as const;
  const saved = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, index) => { if (saved[index] === undefined) delete process.env[name]; else process.env[name] = saved[index]; }));
  for (const name of names) delete process.env[name];
  // Allowed, the performance runner goes on to its own refusal: no operator is configured.
  await assert.rejects(runPerformance(workspace(t), 'https://qualification.invalid', undefined, ['--allow-production-qualification']),
    /OQ_USERNAME and OQ_PASSWORD/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

// ---------------------------------------------------------------------------
// The case journal: an interrupted run keeps the cases it completed (IR-166)
// ---------------------------------------------------------------------------

/** A retained synthetic package in a temporary synthetic data root, from a clean temporary framework checkout. */
function syntheticPackage(t: { after(callback: () => void): void }) {
  const dataRoot = workspace(t);
  fs.writeFileSync(path.join(dataRoot, SYNTHETIC_ROOT_MARKER), 'Synthetic-trial data root for a contract test.\n');
  t.after(() => setEvidenceMarking(undefined));
  return createPackage({
    retainRoot: path.join(dataRoot, 'runs', 'validation-packages'), version: 'journal-v1', executed: true,
    syntheticBasis: ['synthetic-qualification'], frameworkCheckout: temporaryCheckout(t, 'accura-journal-framework-'),
  });
}

const journalLines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

test('two journaled suites of an interrupted run are kept, every other case is RUN_INTERRUPTED, and the sealed package verifies (IR-166)', t => {
  const evidencePackage = syntheticPackage(t);
  const dir = evidencePackage.dir;
  const journal = caseJournalPath(dir, 'oq');
  // Suite one, then suite two; a case journaled again (a remapped row) is recovered from its last line.
  appendCaseJournal(dir, 'oq', [result({ requestHeaders: { Authorization: 'Bearer synthetic-journal-token' } }),
    result({ testCaseId: 'OQ-002', passed: false, notes: 'Synthetic failure' }), result({ testCaseId: 'OQ-AUTH' })]);
  appendCaseJournal(dir, 'oq', [result({ testCaseId: 'OQ-003' }), result({ testCaseId: 'OQ-002', notes: 'Synthetic remapped pass' })]);
  const lines = journalLines(journal);
  assert.equal(lines.length, 5);
  // Each line is redacted and stamped as saveEvidence saves it.
  assert.equal(fs.readFileSync(journal, 'utf8').includes('synthetic-journal-token'), false);
  for (const line of lines) {
    assert.ok(!Number.isNaN(Date.parse(line.journaledAt)));
    assert.deepEqual([line.record.synthetic, line.record.retention], [true, undefined], line.record.testCaseId);
  }
  // A line the interruption cut short is left out and counted.
  fs.appendFileSync(journal, '{"journaledAt":"2026-10-25T00:00:00Z","record":{"testCaseId":"OQ-0');

  const recovered = recoverFromJournal(dir, 'oq', OQ_CASE_IDS, 'a synthetic interruption')!;
  const byCase = new Map(recovered.map(row => [row.testCaseId, row]));
  assert.deepEqual([byCase.get('OQ-001')!.passed, byCase.get('OQ-002')!.notes, byCase.get('OQ-003')!.passed, byCase.get('OQ-AUTH')!.passed],
    [true, 'Synthetic remapped pass', true, true]);
  const interrupted = OQ_CASE_IDS.filter(id => !['OQ-001', 'OQ-002', 'OQ-003'].includes(id));
  for (const id of interrupted) {
    const row = byCase.get(id)!;
    assert.deepEqual([row.method, row.passed, row.outcomeCode], ['CONTRACT', false, RUN_INTERRUPTED], id);
    assert.match(row.notes, /^Not executed: the run was interrupted \(a synthetic interruption\) before this case recorded a result\.$/, id);
  }
  const marker = byCase.get('OQ-RUN-INTERRUPTED')!;
  assert.deepEqual([marker.method, marker.passed, marker.outcomeCode], ['CONTRACT', false, RUN_INTERRUPTED]);
  assert.deepEqual(marker.responseBody, { reason: 'a synthetic interruption', journaled: 4, notExecuted: interrupted.length, unreadableJournalLines: 1 });
  assert.equal(recovered.length, OQ_CASE_IDS.length + 2);
  // Saved once through saveEvidence: the saved records are the recovered ones, and the journal is spent.
  assert.deepEqual(loadEvidence(dir, 'oq').map(row => row.testCaseId), recovered.map(row => row.testCaseId));
  assert.equal(loadEvidence(dir, 'oq').every(row => row.synthetic === true), true);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(recoverFromJournal(dir, 'oq', OQ_CASE_IDS), undefined, 'no journal, nothing to recover');

  const sealed = sealPackage(evidencePackage);
  const verified = verifyPackage(sealed.dir);
  assert.equal(verified.ok, true, verified.problems.join('; '));
  const manifest = JSON.parse(fs.readFileSync(sealed.manifestPath, 'utf8'));
  assert.deepEqual(manifest.categories, [{ category: 'oq', total: OQ_CASE_IDS.length + 2, passed: 4, failed: OQ_CASE_IDS.length - 2,
    manual: 0, notExecuted: interrupted.length + 1 }]);
});

test('a complete save spends the journal, so a journaled category keeps the files of one never journaled (IR-166)', t => {
  const journaledDir = workspace(t), plainDir = workspace(t);
  const rows = [result({ testCaseId: 'PQ-001' }), result({ testCaseId: 'PQ-002' }), result({ testCaseId: 'PQ-LOGOUT' })];
  appendCaseJournal(journaledDir, 'pq', rows.slice(0, 1));
  appendCaseJournal(journaledDir, 'pq', rows.slice(1));
  assert.equal(journalLines(caseJournalPath(journaledDir, 'pq')).length, 3);
  saveEvidence(journaledDir, 'pq', rows);
  saveEvidence(plainDir, 'pq', rows);
  assert.equal(fs.existsSync(caseJournalPath(journaledDir, 'pq')), false);
  assert.deepEqual(fs.readdirSync(path.join(journaledDir, 'evidence', 'pq')).sort(), fs.readdirSync(path.join(plainDir, 'evidence', 'pq')).sort());
  // Recovery after a runner stopped: only a journaled category without results is saved, with its own registry.
  appendCaseJournal(journaledDir, 'iq', [result({ testCaseId: 'IQ-001' })]);
  assert.deepEqual(recoverJournaledCategories(journaledDir, category => category === 'iq' ? ['IQ-001', 'IQ-002'] : [], 'the IQ Runner stopped'),
    ['iq']);
  assert.deepEqual(loadEvidence(journaledDir, 'iq').map(row => [row.testCaseId, row.outcomeCode ?? null]),
    [['IQ-001', null], ['IQ-002', RUN_INTERRUPTED], ['IQ-RUN-INTERRUPTED', RUN_INTERRUPTED]]);
  assert.deepEqual(recoverJournaledCategories(journaledDir, () => [], 'again'), []);
  // A journal that cannot be written warns and never stops the run.
  const warn = t.mock.method(console, 'error', () => undefined);
  appendCaseJournal(journaledDir, 'dr', [result({ testCaseId: '../escape' })]);
  assert.equal(fs.existsSync(caseJournalPath(journaledDir, 'dr')), false);
  assert.match(String(warn.mock.calls[0].arguments[0]), /\[WARN\] DR case journal not written: Invalid evidence/);
});

test('the IQ runner journals each check group, bound to the release, before its API checks, and a complete run leaves no journal (IR-166)', async t => {
  const ws = workspace(t);
  const api = path.join(ws, 'libreclinica-api');
  commitCheckout(api, { 'package.json': `${JSON.stringify({ name: 'synthetic-api', version: '0.0.0-synthetic', engines: { node: '>=20' } })}\n` });
  const output = workspace(t);
  const journal = caseJournalPath(output, 'iq');
  let atHealth: Array<{ record: EvidenceResult }> = [];
  const server = http.createServer((request, response) => {
    // The file checks ran and were journaled before the first request.
    if (request.url === '/health') atHealth = journalLines(journal);
    const open = request.url === '/health';
    response.writeHead(open ? 200 : 401, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(open ? { status: 'ok', version: SYSTEM_INFO.version } : { success: false }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  t.after(() => setReleaseIdentity(undefined));
  // A release that is not the checkout's HEAD: the journaled copies fail the binding as the saved records do.
  setReleaseIdentity(releaseIdentityFromInputs({ api: 'a'.repeat(40), ui: 'b'.repeat(40), core: 'c'.repeat(40) }));
  const results = await runIq(output, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ws, []);
  const fileCases = IQ_CASE_IDS.filter(id => !['IQ-001', 'IQ-002', 'IQ-031','IQ-036'].includes(id));
  assert.deepEqual(atHealth.map(line => line.record.testCaseId).sort(), [...fileCases].sort());
  const journaled = atHealth.find(line => line.record.testCaseId === 'IQ-003')!.record;
  const saved = results.find(row => row.testCaseId === 'IQ-003')!;
  assert.deepEqual([journaled.outcomeCode, saved.outcomeCode], ['SOURCE_NOT_RELEASE_UNDER_TEST', 'SOURCE_NOT_RELEASE_UNDER_TEST']);
  assert.equal(journaled.notes, saved.notes);
  assert.equal(journaled.releaseUnderTest?.identityHash, currentReleaseIdentity()!.identityHash);
  assert.equal(fs.existsSync(journal), false, 'the complete save spent the journal');
  assert.equal(fs.readdirSync(path.join(output, 'evidence', 'iq')).some(name => name.endsWith('.jsonl')), false);
});

test('the PQ runner journals each step group before the next one starts, and a complete run leaves no journal (IR-166)', async t => {
  const auth = require('../runners/auth');
  const names = ['OQ_USERNAME', 'OQ_PASSWORD'] as const;
  const saved = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, index) => { if (saved[index] === undefined) delete process.env[name]; else process.env[name] = saved[index]; }));
  Object.assign(process.env, { OQ_USERNAME: 'synthetic-pq-operator', OQ_PASSWORD: 'synthetic-pq-secret' });
  const output = workspace(t);
  const journal = caseJournalPath(output, 'pq');
  const login = result({ testCaseId: 'PQ-000', endpoint: '/api/auth/login', method: 'POST' });
  t.mock.method(auth, 'login', async () => ({ evidence: login, session: { token: 'synthetic-session', userId: 7, orgId: 8 } }));
  const atRequest: string[][] = [];
  t.mock.method(globalThis, 'fetch', async () => {
    atRequest.push(fs.existsSync(journal) ? journalLines(journal).map(line => line.record.testCaseId) : []);
    return new Response(JSON.stringify({ success: false }), { status: 503, headers: { 'Content-Type': 'application/json' } });
  });
  const results = await runPq(output, 'http://127.0.0.1:9');
  // The login was journaled before the first request, and the logout request saw every earlier group journaled.
  assert.deepEqual(atRequest[0], ['PQ-000']);
  const backfilled = (row: EvidenceResult) => row.notes === 'Manual verification required: PQ case did not execute.';
  assert.deepEqual(new Set(atRequest.at(-1)), new Set(results.filter(row => row.testCaseId !== 'PQ-LOGOUT' && !backfilled(row)).map(row => row.testCaseId)));
  assert.ok(atRequest.at(-1)!.length > 1);
  assert.equal(fs.existsSync(journal), false);
});

test('the OQ runner journals each TA3 suite as it completes, and keeps them when the TA3 run then throws (IR-166)', async t => {
  const ta3 = require('../runners/oq-ta3-runner');
  const output = workspace(t), copy = workspace(t);
  const journal = caseJournalPath(output, 'oq');
  let journaledBeforeThrow: string[] = [];
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('No request may be made'); });
  const suite13 = [result({ testCaseId: 'OQ-206', notes: 'Synthetic suite 13 case' }),
    result({ testCaseId: 'OQ-TA3-SUITE-13', notes: 'Synthetic suite 13 session row', responseBody: { owned: ['synthetic-record'] } })];
  const suite14 = [result({ testCaseId: 'OQ-215', notes: 'Synthetic suite 14 case' }), result({ testCaseId: 'OQ-TA3-SUITE-14', notes: 'Synthetic suite 14 session row' })];
  t.mock.method(ta3, 'runTa3Suites', async (_url: string, _plan: unknown, _selection: number[], options: { onSuiteComplete?: (rows: EvidenceResult[]) => void }) => {
    options.onSuiteComplete?.(suite13);
    options.onSuiteComplete?.(suite14);
    journaledBeforeThrow = journalLines(journal).map(line => line.record.testCaseId);
    fs.mkdirSync(path.dirname(caseJournalPath(copy, 'oq')), { recursive: true });
    fs.copyFileSync(journal, caseJournalPath(copy, 'oq'));
    // A later suite's session.open throws outside the per-suite try.
    throw new Error('Synthetic TA3 interruption');
  });
  const results: EvidenceResult[] = await runOq(output, 'http://127.0.0.1:9', undefined, [], { suites: { base: false, ta3: [13, 14] } });
  const suiteOf = (id: string) => oqSuiteOf(id)?.suite;
  const baseIds = OQ_CASE_IDS.filter(id => suiteOf(id)! <= 12);
  const unselectedTa3 = OQ_CASE_IDS.filter(id => [15, 16, 17, 18].includes(suiteOf(id)!));
  // Before any suite ran, the cases no execution decides were journaled; then each suite as it completed.
  assert.deepEqual(journaledBeforeThrow, [...baseIds, ...unselectedTa3, 'OQ-206', 'OQ-TA3-SUITE-13', 'OQ-215', 'OQ-TA3-SUITE-14']);
  // The finished suites' rows are kept; only the cases no suite recorded are not executed.
  const byCase = new Map(results.map(row => [row.testCaseId, row]));
  for (const row of [...suite13, ...suite14]) assert.deepEqual(byCase.get(row.testCaseId), row, row.testCaseId);
  for (const id of OQ_CASE_IDS.filter(id => [13, 14].includes(suiteOf(id)!) && !['OQ-206', 'OQ-215'].includes(id))) {
    assert.equal(byCase.get(id)!.outcomeCode, 'PREREQUISITE_MISSING', id);
  }
  assert.equal(byCase.get('OQ-TA3-EXECUTION')!.passed, false);
  const saved = new Map(loadEvidence(output, 'oq').map(row => [row.testCaseId, row]));
  assert.deepEqual([saved.get('OQ-206')!.notes, saved.get('OQ-206')!.outcomeCode, saved.get('OQ-TA3-SUITE-13')!.responseBody],
    ['Synthetic suite 13 case', undefined, { owned: ['synthetic-record'] }]);
  assert.equal(saved.get('OQ-215')!.notes, 'Synthetic suite 14 case');
  assert.equal(fs.existsSync(journal), false);
  // Had the run been interrupted there, recovery keeps the complete run's outcome for the cases that were never to run.
  const recovered = new Map(recoverFromJournal(copy, 'oq', OQ_CASE_IDS, 'a synthetic interruption')!.map(row => [row.testCaseId, row]));
  for (const id of [...baseIds, ...unselectedTa3]) assert.equal(recovered.get(id)!.outcomeCode, 'OQ_SUITE_NOT_SELECTED', id);
  assert.equal(recovered.get('OQ-207')!.outcomeCode, RUN_INTERRUPTED);
  assert.equal(recovered.get('OQ-206')!.notes, 'Synthetic suite 13 case');
});

test('the OQ runner journals each base suite as it completes, after the cases not automated (IR-166)', async t => {
  const auth = require('../runners/auth');
  const names = ['OQ_USERNAME', 'OQ_PASSWORD'] as const;
  const savedEnv = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, index) => { if (savedEnv[index] === undefined) delete process.env[name]; else process.env[name] = savedEnv[index]; }));
  Object.assign(process.env, { OQ_USERNAME: 'synthetic-oq-operator', OQ_PASSWORD: 'synthetic-oq-secret' });
  const output = workspace(t);
  const journal = caseJournalPath(output, 'oq');
  t.mock.method(auth, 'login', async (_url: string, _username: string, _password: string, testCaseId = 'OQ-LOGIN') =>
    ({ evidence: result({ testCaseId, endpoint: '/api/auth/login', method: 'POST' }), session: { token: 'synthetic-session', userId: 7, orgId: 8 } }));
  const atRequest: Array<Set<string>> = [];
  t.mock.method(globalThis, 'fetch', async () => {
    atRequest.push(new Set(fs.existsSync(journal) ? journalLines(journal).map(line => line.record.testCaseId) : []));
    return new Response(JSON.stringify({ success: false }), { status: 503, headers: { 'Content-Type': 'application/json' } });
  });
  const results: EvidenceResult[] = await runOq(output, 'http://127.0.0.1:9', undefined, [], { suites: { base: true, ta3: [] } });
  // The cases a suite recorded (not the registry backfill).
  const ran = (suite: number) => results.filter(row => oqSuiteOf(row.testCaseId)?.suite === suite && row.notes !== 'This OQ case did not execute.'
    && !OQ_NOT_AUTOMATED.has(row.testCaseId)).map(row => row.testCaseId);
  // OQ-008 is the login quota probe, which runs after suites 13 to 18.
  const [suite1, suite2, suite12] = [ran(1).filter(id => id !== 'OQ-008'), ran(2), ran(12)];
  assert.ok(suite1.length && suite2.length && suite12.length);
  // The first request saw only the cases no execution decides: the cases not automated and the unselected TA3 suites.
  assert.deepEqual([...atRequest[0]].filter(id => oqSuiteOf(id)!.suite <= 12), [...OQ_NOT_AUTOMATED]);
  // A request during suite 2 saw suite 1 journaled, and one before the run's logout saw suite 12 journaled.
  assert.ok(atRequest.some(ids => suite1.every(id => ids.has(id)) && !suite2.some(id => ids.has(id))), 'suite 1 journaled before suite 2 ended');
  assert.ok(atRequest.some(ids => suite12.every(id => ids.has(id)) && !ids.has('OQ-RUN-LOGOUT')), 'suite 12 journaled before the logout');
  assert.equal(fs.existsSync(journal), false);
});
