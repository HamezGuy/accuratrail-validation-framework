import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generate, type ReleaseGateEvidenceSource } from '../generators/16-release-gate-checklist';
import { generate as reportSummary } from '../generators/12-validation-summary';
import { generate as executionRecords } from '../generators/20-test-execution-records';
import { IQ_CASE_IDS, PQ_CASE_IDS } from '../config/qualification-case-ids';
import { OQ_CASE_IDS } from '../config/oq-case-registry';
import { currentEvidenceMarking, DEVELOPMENT_RUN_NOTICE, saveEvidence, setEvidenceMarking, type EvidenceCategory, type EvidenceResult } from '../runners/evidence-capture';
import { releaseIdentityFromInputs, releaseStamp, setReleaseIdentity } from '../runners/release-identity';
import { temporaryDirectory } from './generated-documents';

const deployed={api:'a'.repeat(40),ui:'b'.repeat(40),core:'c'.repeat(40),training:'none'};
const selected={...releaseIdentityFromInputs(deployed),framework:{commit:'f'.repeat(40),dirty:false},
  target:{url:'https://fixture.invalid/health',status:200,observedAt:'2026-11-30T00:00:00Z',release:deployed}};
const stamp=releaseStamp(selected);
test.beforeEach(()=>setReleaseIdentity(selected));
test.afterEach(()=>setReleaseIdentity(undefined));
function row(testCaseId: string, override: Partial<EvidenceResult> = {}): EvidenceResult {
  return { testCaseId, timestamp: '2026-11-30T00:00:00Z', endpoint: '/fixture', method: 'GET', responseStatus: 200,
    responseBody: {}, passed: true, notes: 'Synthetic qualification fixture', releaseUnderTest: stamp, ...override };
}
function readChecklist(dir: string): string {
  return fs.readFileSync(path.join(dir, '16-release-gate-checklist.md'), 'utf8');
}
type Fixture = Partial<Record<EvidenceCategory, EvidenceResult[]>>;
function report(t: TestContext, data: Fixture): string {
  const directory = temporaryDirectory(t, 'accura-release-gate-');
  const source: ReleaseGateEvidenceSource = { records: category => data[category] ?? [], hasDocument: () => true };
  generate(directory, directory, source);
  return readChecklist(directory);
}
function gate(document: string, name: string): string {
  const line = document.split('\n').find(line => line.includes(`| ${name} |`));
  assert.ok(line, `missing gate ${name}`);
  return line;
}
function status(document: string, name: string): string {
  return gate(document, name).split('|')[3].trim();
}

test('five unrelated passed records cannot clear IQ, PQ/UAT or restoration through the normal file entry point', t => {
  const dir = temporaryDirectory(t, 'accura-release-gate-');
  saveEvidence(dir, 'iq', ['IQ-026', 'IQ-027', 'IQ-028'].map(id => row(id)));
  saveEvidence(dir, 'pq', ['PQ-021', 'PQ-022'].map(id => row(id)));
  fs.writeFileSync(path.join(dir, '02-validation-plan.md'), '# Generated plan');
  generate(dir, dir);
  const document = readChecklist(dir);
  assert.equal(status(document, 'IQ passed'), 'Incomplete');
  assert.equal(status(document, 'PQ/UAT passed'), 'Incomplete');
  assert.equal(status(document, 'Backup/restore tested'), 'Pending');
  assert.equal(status(document, 'OQ passed'), 'Pending');
  assert.equal(status(document, 'Validation Plan approved'), 'Pending');
  assert.match(gate(document, 'Validation Plan approved'), /Document generated/);
  assert.match(gate(document, 'Required SOPs approved'), /Document missing/);
  assert.match(document, /\| PASS \| 0 \|/);
  assert.match(document, /24 gate\(s\) require controlled disposition/);
  reportSummary(dir,dir); executionRecords(dir,dir);
  const summary=fs.readFileSync(path.join(dir,'12-validation-summary.md'),'utf8');
  const execution=fs.readFileSync(path.join(dir,'20-test-execution-records.md'),'utf8');
  assert.match(summary,/5 of \d+ required IQ\/OQ\/PQ cases recorded, 5 runner passes/);
  assert.match(execution,/3 of 36 required cases recorded/);
  assert.doesNotMatch(summary+execution,/5 registry cases executed, 5 passed \(100|All acceptance criteria were met|✅ Complete/);
  const counts = [...document.matchAll(/^\| (?:PASS|FAIL|Incomplete|Pending) \| (\d+) \|$/gm)];
  assert.equal(counts.reduce((total, match) => total + Number(match[1]), 0), 24);
});

test('every IQ case is required, and a recorded failed case or unsuccessful cleanup holds the complete suite', t => {
  const complete = IQ_CASE_IDS.map(id => row(id));
  assert.equal(status(report(t, { iq: complete }), 'IQ passed'), 'PASS');
  assert.equal(status(report(t, { iq: complete.slice(1) }), 'IQ passed'), 'Incomplete');
  assert.equal(status(report(t, { iq: [row('IQ-001', { passed: false, responseStatus: 500 }), ...complete.slice(1)] }), 'IQ passed'), 'FAIL');
  assert.equal(status(report(t, { iq: [...complete, row('IQ-RUN-INTERRUPTED', { passed: false, method: 'CONTRACT' })] }), 'IQ passed'), 'FAIL');
});

test('manual, unselected and missing checks remain visible and cannot become release or witnessed UAT evidence', t => {
  const oq = OQ_CASE_IDS.map(id => row(id));
  const pq = ['PQ-000', ...PQ_CASE_IDS].map(id => row(id));
  const complete = report(t, { oq, pq: [...pq, row('PQM-021')], dr: [row('DR-005', { method: 'MANUAL', passed: false })] });
  assert.equal(status(complete, 'OQ passed'), 'Pending');
  assert.equal(status(complete, 'PQ/UAT passed'), 'Pending');
  assert.match(gate(complete, 'PQ/UAT passed'), /PQM-001 through PQM-022/);
  assert.equal(status(complete, 'Backup/restore tested'), 'Pending');
  assert.equal(status(complete, 'Part 11 technical control suite tested'), 'Pending');
  const selected = oq.map(record => record.testCaseId === 'OQ-206'
    ? row('OQ-206', { method: 'CONTRACT', passed: false, outcomeCode: 'OQ_SUITE_NOT_SELECTED' }) : record);
  assert.equal(status(report(t, { oq: selected }), 'OQ passed'), 'Incomplete');
});

test('ambiguous or internally inconsistent evidence from a source cannot clear a required test', t => {
  const remaining = IQ_CASE_IDS.slice(1).map(id => row(id));
  for (const manual of [
    row('IQ-001', { method: 'MANUAL', passed: true }),
    row('IQ-001', { method: 'CONTRACT', responseBody: null, responseStatus: 0, passed: true }),
  ]) assert.equal(status(report(t, { iq: [manual, ...remaining] }), 'IQ passed'), 'Incomplete');
  for (const failed of [
    row('IQ-001', { passed: true, captureError: 'Fixture capture failed' }),
    row('IQ-001', { passed: true, responseStatus: 0 }),
    row('IQ-001', { method: 'CONTRACT', responseStatus: 500, passed: false }),
    row('IQ-001', { method: 'CONTRACT', responseStatus: 0, passed: false, outcomeCode: 'IQ_CHECK_ERROR' }),
  ]) assert.equal(status(report(t, { iq: [failed, ...remaining] }), 'IQ passed'), 'FAIL');
  assert.equal(status(report(t, { iq: [row('IQ-001', { responseStatus: 401 }), ...remaining] }), 'IQ passed'), 'PASS');
  assert.throws(() => report(t, { iq: [row('IQ-001'), row('IQ-001')] }), /Duplicate qualification test case/);
});

test('export needs the PDF, audit, CSV and native source evidence from the same release', t => {
  const oq = ['OQ-032', 'OQ-047', 'OQ-048', 'OQ-067'].map(id => row(id));
  assert.equal(status(report(t, { oq, pq: [row('PQ-020')] }), 'Record export tested'), 'Incomplete');
  assert.equal(status(report(t, { oq, pq: [row('PQ-035')] }), 'Record export tested'), 'PASS');
  const legacy = row('PQ-035');
  delete legacy.releaseUnderTest;
  assert.equal(status(report(t, { oq, pq: [legacy] }), 'Record export tested'), 'Incomplete');
  const other = releaseStamp(releaseIdentityFromInputs({ api: 'd'.repeat(40), ui: 'b'.repeat(40), core: 'c'.repeat(40) }));
  assert.equal(status(report(t, { oq, pq: [row('PQ-035', { releaseUnderTest: other })] }), 'Record export tested'), 'Incomplete');
  assert.equal(status(report(t, { oq, pq: [row('PQ-035', { relatedEvidence: [row('SOURCE-EXCHANGE', { releaseUnderTest: other })] })] }), 'Record export tested'), 'Incomplete');
  assert.equal(status(report(t, {oq:[...oq,row('OQ-AUTH-CLEANUP',{method:'CONTRACT',passed:false})],pq:[row('PQ-035')]}),'Record export tested'),'FAIL');
  assert.throws(() => report(t, { oq: [...oq, row('PQ-035')] }), /belongs outside oq evidence/);
});

test('persisted markings survive reopening a complete run and explain its release disposition', t => {
  const previous = currentEvidenceMarking();
  t.after(() => setEvidenceMarking(previous));
  for (const [synthetic, retained, expected] of [
    [false, false, 'Incomplete'],
    [true, true, 'Incomplete'],
    [true, false, 'Incomplete'],
    [false, true, 'PASS'],
  ] as const) {
    const dir = temporaryDirectory(t, 'accura-release-marking-');
    setEvidenceMarking({ synthetic, retained });
    saveEvidence(dir, 'iq', IQ_CASE_IDS.map(id => row(id)));
    setEvidenceMarking(undefined);
    generate(dir, dir);
    const checklist = readChecklist(dir);
    const iq = gate(checklist, 'IQ passed');
    assert.equal(status(checklist, 'IQ passed'), expected);
    assert.match(iq, /36 of 36 required runner cases passed/);
    assert.equal(iq.includes(DEVELOPMENT_RUN_NOTICE), !retained);
    assert.equal(iq.includes('Synthetic engineering evidence'), synthetic);
  }
});

test('mixed release evidence, including marked supporting records, holds the specific gate and preserves observed failures', t => {
  const dir = temporaryDirectory(t, 'accura-release-mixed-');
  const oq = ['OQ-032', 'OQ-047', 'OQ-048', 'OQ-067'].map(id => row(id));
  saveEvidence(dir, 'oq', oq);
  saveEvidence(dir, 'pq', [row('PQ-035', { relatedEvidence: [row('SOURCE-EXCHANGE', { synthetic: true })] })]);
  saveEvidence(dir, 'iq', IQ_CASE_IDS.map((id, index) => index === 0
    ? row(id, { passed: false, responseStatus: 500, retention: DEVELOPMENT_RUN_NOTICE }) : row(id)));
  generate(dir, dir);
  const checklist = readChecklist(dir);
  assert.equal(status(checklist, 'Record export tested'), 'Incomplete');
  assert.match(gate(checklist, 'Record export tested'), /Synthetic engineering evidence/);
  assert.equal(status(checklist, 'IQ passed'), 'FAIL');
  assert.match(gate(checklist, 'IQ passed'), /IQ-001.*Development run/);

  const releaseCases = IQ_CASE_IDS.map(id => row(id));
  const mixedCase = report(t, { iq: [row('IQ-001', { synthetic: true }), ...releaseCases.slice(1)] });
  assert.equal(status(mixedCase, 'IQ passed'), 'Incomplete');
  assert.match(gate(mixedCase, 'IQ passed'), /Synthetic engineering evidence/);
  const mixed = report(t, { iq: [...releaseCases, row('IQ-SETUP', { retention: DEVELOPMENT_RUN_NOTICE })] });
  assert.equal(status(mixed, 'IQ passed'), 'Incomplete');
  assert.match(gate(mixed, 'IQ passed'), /Development run/);
});

test('the active run marking also applies when the source returns unmarked records', t => {
  const previous = currentEvidenceMarking();
  t.after(() => setEvidenceMarking(previous));
  setEvidenceMarking({ retained: true, synthetic: true });
  const checklist = report(t, { iq: IQ_CASE_IDS.map(id => row(id)) });
  assert.equal(status(checklist, 'IQ passed'), 'Incomplete');
  assert.match(gate(checklist, 'IQ passed'), /Synthetic engineering evidence/);
});

test('dirty, unobserved and mismatched targets and unbound sources keep gate open',t=>{
  const rows=IQ_CASE_IDS.map(id=>row(id));
  setReleaseIdentity({...selected,framework:{commit:'f'.repeat(40),dirty:true}});
  assert.match(gate(report(t,{iq:rows}),'IQ passed'),/Framework checkout is dirty/);
  setReleaseIdentity(undefined);
  assert.match(gate(report(t,{iq:rows}),'IQ passed'),/unconfirmed at the target/);
  setReleaseIdentity(selected);
  assert.match(gate(report(t,{iq:[row('IQ-001',{relatedEvidence:[row('SOURCE-EXCHANGE',{responseBody:{sourceBinding:{verified:false}}})]}),...rows.slice(1)]}),'IQ passed'),/Source-to-release binding unverified/);
  assert.match(gate(report(t,{iq:[row('IQ-001',{responseBody:{sourceBinding:{verified:false}}}),...rows.slice(1)]}),'IQ passed'),/Source-to-release binding unverified/);
});
