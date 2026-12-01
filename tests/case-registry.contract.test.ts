import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  OQ_CASE_IDS, OQ_NOT_AUTOMATED, OQ_SUITES, TA3_OQ_SUITES, oqSuiteCaseIds, oqSuiteOf, parseOqSuiteSelection,
} from '../config/oq-case-registry';
import { TA3_ACCOUNTS, TA3_OQ_CASES, ta3RegulatoryRef } from '../config/ta3-oq-cases';
import { TA3_INSPECTION_COVERAGE } from '../config/ta3-inspection-coverage';
import { E6_R3_REFERENCES } from '../config/regulatory-scope';
import { canonicalJson } from '../runners/evidence-capture';
import type { TrainingEvidenceSource } from '../generators/15-training-matrix';
import { runnerCaseCheck } from '../generators/helpers/evidence-linker';
import { TESTS_LIVE_MAPPINGS } from '../config/tests-live-mapping';
import { generate as generateOqProtocol } from '../generators/08-oq-protocol';
import { generate as generateTraceability } from '../generators/06-traceability-matrix';
import {
  generate as generateTrainingMatrix, retainTrainingInspectionEvidence, verifyTrainingInspectionEvidence,
} from '../generators/15-training-matrix';
import { defaultWorkspaceRoot, resolveTestsLiveRoot } from '../collectors/workspace-paths';

function workspace(t: { after(callback: () => void): void }): string {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'accura-case-registry-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('the OQ protocol lists exactly the registry cases the runner records', t => {
  // Suites 13 to 18 (OQ-206 to OQ-244) are appended after OQ-205 without renumbering.
  assert.equal(OQ_CASE_IDS.length, 244);
  assert.deepEqual([OQ_CASE_IDS[0], OQ_CASE_IDS[204], OQ_CASE_IDS[205], OQ_CASE_IDS[243]], ['OQ-001', 'OQ-205', 'OQ-206', 'OQ-244']);
  const directory = workspace(t);
  generateOqProtocol(directory, directory);
  const protocol = fs.readFileSync(path.join(directory, '08-oq-protocol.md'), 'utf8');
  const listed = [...protocol.matchAll(/^### (OQ-\d{3}):|^\| (OQ-\d{3}) \|/gm)].map(match => match[1] ?? match[2]);
  assert.deepEqual(listed, [...OQ_CASE_IDS]);
  assert.match(protocol, /\*\*Total test cases:\*\* 244 \(OQ-001 to OQ-244\)/);
  for (const suite of OQ_SUITES) assert.ok(protocol.includes(`## ${suite.title}`), suite.title);
  // The TA3 suites are detailed from the case catalog, with what each case needs and its ICH E6(R3) references.
  const detailed = [...protocol.matchAll(/^### (OQ-\d{3}):/gm)].map(match => match[1]);
  for (const suite of OQ_SUITES.filter(entry => TA3_OQ_SUITES.includes(entry.suite))) {
    for (const id of oqSuiteCaseIds(suite)) assert.ok(detailed.includes(id), `${id} has a detailed protocol block`);
  }
  const block = (id: string) => protocol.slice(protocol.indexOf(`### ${id}:`), protocol.indexOf('### ', protocol.indexOf(`### ${id}:`) + 4));
  assert.match(block('OQ-219'), /- \*\*Needs:\*\* O-1/);
  assert.match(block('OQ-237'), /- \*\*Needs:\*\* M-2/);
  assert.match(block('OQ-207'), /- \*\*ICH E6\(R3\):\*\* ICH E6\(R3\) Annex 1, 3\.12 Noncompliance/);
  assert.match(protocol, /dedicated duplicate armed synthetic study that a `ta3-oq-plan\/1` names/);
  for (const id of OQ_NOT_AUTOMATED) {
    const block = protocol.slice(protocol.indexOf(`### ${id}:`), protocol.indexOf('### ', protocol.indexOf(`### ${id}:`) + 4));
    assert.match(block, /Not executed by the automated OQ runner/);
  }

  const runner = fs.readFileSync(path.join(__dirname, '..', 'runners', 'oq-runner.ts'), 'utf8');
  assert.doesNotMatch(runner, /id <= 205/);
  assert.match(runner, /for \(const testCaseId of OQ_CASE_IDS\)/);
  const registry = new Set(OQ_CASE_IDS);
  // The TA3 runner records the TA3 cases; every case literal of either runner is a registry case.
  const ta3Runner = fs.readFileSync(path.join(__dirname, '..', 'runners', 'oq-ta3-runner.ts'), 'utf8');
  const runnerIds = new Set([...`${runner}\n${ta3Runner}`.matchAll(/'(OQ-\d{3})'/g)].map(match => match[1]));
  assert.deepEqual([...runnerIds].filter(id => !registry.has(id)), []);
  const ta3Ids = new Set([...ta3Runner.matchAll(/runCase\('(OQ-\d{3})'/g)].map(match => match[1]));
  assert.deepEqual([...ta3Ids].sort(), TA3_OQ_CASES.map(entry => entry.id), 'the TA3 runner runs every TA3 case once');
});

test('the TA3 case catalog holds exactly suites 13 to 18 in registry order, each with its references', () => {
  const ta3 = OQ_SUITES.filter(suite => TA3_OQ_SUITES.includes(suite.suite));
  assert.deepEqual(ta3.map(suite => [suite.suite, suite.first, suite.last]),
    [[13, 206, 214], [14, 215, 218], [15, 219, 226], [16, 227, 231], [17, 232, 238], [18, 239, 244]]);
  assert.deepEqual(TA3_OQ_CASES.map(entry => entry.id), ta3.flatMap(oqSuiteCaseIds));
  for (const entry of TA3_OQ_CASES) {
    assert.equal(oqSuiteOf(entry.id)?.suite, entry.suite, entry.id);
    assert.match(entry.requirement, /^URS-(08[1-9]|09[0-9]|10[01])$/, entry.id);
    assert.ok(entry.e6r3.length > 0 && entry.e6r3.every(key => key in E6_R3_REFERENCES), entry.id);
    assert.ok(entry.accounts.length > 0 && entry.accounts.every(account => TA3_ACCOUNTS.includes(account)), entry.id);
    assert.ok(entry.steps.length > 0 && entry.title && entry.expectedResult && entry.needs, entry.id);
    assert.match(ta3RegulatoryRef(entry), /^§11\.\d+(\([a-z]\))?(, §11\.\d+(\([a-z]\))?)*; ICH E6\(R3\) /, entry.id);
    // No em or en dash in text the protocol prints.
    assert.doesNotMatch(JSON.stringify(entry), /[–—]/, entry.id);
    // Generators may cite the case: its implemented check is recorded.
    assert.ok(runnerCaseCheck(entry.id).check.length > 40, entry.id);
    assert.doesNotMatch(runnerCaseCheck(entry.id).check, /[–—]/, entry.id);
  }
});

test('--oq-suites selects the base suites 1 to 12 together and any TA3 suites', () => {
  assert.deepEqual(parseOqSuiteSelection('13-18'), { base: false, ta3: [13, 14, 15, 16, 17, 18] });
  assert.deepEqual(parseOqSuiteSelection('1-12, 15'), { base: true, ta3: [15] });
  assert.deepEqual(parseOqSuiteSelection('16,13'), { base: false, ta3: [13, 16] });
  assert.deepEqual(parseOqSuiteSelection('1-18'), { base: true, ta3: [13, 14, 15, 16, 17, 18] });
  assert.throws(() => parseOqSuiteSelection('1-5'), /suites 1 to 12 together or not at all/);
  assert.throws(() => parseOqSuiteSelection('19'), /names suite 19/);
  assert.throws(() => parseOqSuiteSelection('18-13'), /is reversed/);
  assert.throws(() => parseOqSuiteSelection(''), /takes suite numbers and ranges/);
  assert.throws(() => parseOqSuiteSelection('13;14'), /takes suite numbers and ranges/);
});

test('the TA3 inspection coverage list is W-1\'s: 39 tables in order, two segmented only, then the late block with owners', () => {
  const core = TA3_INSPECTION_COVERAGE.filter(entry => !entry.late);
  assert.equal(core.length, 39);
  assert.deepEqual(core.filter(entry => entry.segmentedOnly).map(entry => entry.table), ['acc_deviation_evaluations', 'acc_deviation_evidence_blobs']);
  assert.deepEqual([core.indexOf(core.find(entry => entry.table === 'acc_deviation_evaluations')!), core.length - 1], [16, 38]);
  const late = TA3_INSPECTION_COVERAGE.filter(entry => entry.late);
  assert.deepEqual(TA3_INSPECTION_COVERAGE.slice(39), late, 'the late block follows the 39');
  assert.deepEqual([...new Set(late.map(entry => entry.late!.item))], ['C-3', 'O-2', 'U-2', 'H-1', 'I-2', 'F-2', 'N-6', 'MR-1', 'MR-3']);
  assert.equal(new Set(TA3_INSPECTION_COVERAGE.map(entry => entry.table)).size, TA3_INSPECTION_COVERAGE.length);
  assert.ok(TA3_INSPECTION_COVERAGE.every(entry => /^acc_[a-z0-9_]+$/.test(entry.table) && !(entry.late && entry.segmentedOnly)));
});

const fixtureDigest = (value: unknown): string => createHash('sha256').update(canonicalJson(value, 'training fixture')).digest('hex');

type FixtureRow = Record<string, unknown>;
function trainingStores() {
  const cycle = '2a2a2a2a-5050-4242-8181-bbbbbbbbbbbb';
  const assessedAt = '2026-10-02T12:05:00Z', expiry = '2027-10-02T12:05:00Z';
  const result = {passed: true, score: 100, totalQuestions: 1, correctAnswers: 1, certificateNumber: 'fixture-cert', expirationDate: expiry};
  const answers = [{questionId: 5, selectedOptions: [0]}], requestId = '44444444-2222-4000-8888-555555555555';
  const requestHash = fixtureDigest({schemaVersion: 'training-quiz-request/1', userId: 100, courseId: 1, contentRevision: 4,
    recordId: 20, cycleId: cycle, requestId, answers});
  const receipt = {schemaVersion: 'training-assessment/1', grader: 'exact-option-set/1', id: 'aaaaaaaa-0000-4000-8888-cccccccccccc',
    actorUserId: 100, recordId: 20, courseId: 1, cycleId: cycle, attemptNumber: 1,
    courseVersion: '2.0', contentRevision: 4, assessedAt, startedAt: '2026-10-02T12:00:00Z', requestId, requestHash,
    authorityFingerprint: 'c'.repeat(64), contentHash: 'd'.repeat(64), answers,
    grades: [{questionId: 5, selectedOptions: [0], correctOptions: [0], correct: true}], assignments: [], materialProof: null, result};
  const reference = {id: receipt.id, hash: fixtureDigest(receipt), cycleId: cycle, attemptNumber: 1};
  const assigned = {id: 10, user_id: 100, course_id: 1, role: 'coordinator', status: 'assigned', scope: {studyId: 7},
    course_version: '2.0', content_revision: 4, due_at: '2026-10-01T00:00:00Z'};
  const store: Record<string, FixtureRow[]> = {
    acc_training_obligations: [assigned, {...assigned, id: 11, status: 'withdrawn'}],
    acc_training_obligation_events: [], acc_training_impact_plans: [], acc_training_impact_events: [],
    acc_training_courses: [{id: 1, course_code: 'GCP-101', course_name: 'Synthetic GCP', version: '2.0', content_revision: 4,
      passing_score: 80, required_for_roles: ['coordinator'], active: true, validity_period_days: 365}],
    acc_training_slides: [], acc_training_questions: [],
    acc_training_records: [{id: 20, user_id: 100, course_id: 1, status: 'completed', course_version: '2.0',
      content_revision: 4, attempts: 1, assessment_cycle_id: cycle, assessment_receipt: reference, score: 100, certificate_number: 'fixture-cert',
      completed_at: assessedAt, expiration_date: expiry, verified_by: 101, verified_at: '2026-10-03T12:00:00Z'}],
    acc_training_record_history: [{record_id: 20, user_id: 100, course_id: 1, assessment_cycle_id: cycle, event_kind: 'quiz_attempt',
      request_key: requestId, request_hash: requestHash, assessment: {...receipt, hash: reference.hash}}],
    acc_training_material_drafts: [], acc_training_material_publications: [], acc_training_material_events: [], acc_training_audit_log: [],
  };
  return store;
}

function capture(stores = trainingStores()) {
  const tables = Object.entries(stores).map(([table, values]) => {
    const rows = values.map(value => {
      const nativeJson = JSON.stringify(value);
      return {nativeJson, sha256: createHash('sha256').update(nativeJson).digest('hex')};
    });
    return { table, count: rows.length, contentHash: fixtureDigest(rows), rows };
  });
  const body = { nativeStudyId: 7, actorUserId: 1, studyIds: [7], scopes: [{studyId: 7}],
    capturedAt: '2026-10-21T10:00:00.000Z', authorityHash: 'a'.repeat(64), complete: true,
    tables, materialSources: [], sourceChecks: [], impactSources: [], impactChecks: [], originalPins: [],
    gaps: ['Synthetic gap'], limitations: ['Selected retained obligations only.'] };
  return { schemaVersion: 'training-inspection-evidence/1', nonce: 'b'.repeat(32),
    observedAt: '2026-10-21T10:00:01.000Z', consistency: 'training-snapshot-with-separate-native-observations',
    ...body, evidenceHash: fixtureDigest(body) };
}

test('without a training capture the matrix states that nothing is shown instead of a fixed table', t => {
  const directory = workspace(t);
  generateTrainingMatrix(directory, directory);
  const matrix = fs.readFileSync(path.join(directory, '15-training-matrix.md'), 'utf8');
  assert.match(matrix, /No `training-inspection-evidence\/1` capture was supplied/);
  assert.doesNotMatch(matrix, /Developer \/ Maintainer|HIPAA Workforce|\| Required \|/);
});

test('retained matrix counts all assigned obligations and reports only linked historical evidence', t => {
  const directory = workspace(t), source = path.join(directory, 'capture.json'), stores = trainingStores();
  stores.acc_training_courses.push({...stores.acc_training_courses[0], id: 2, active: false, course_code: 'Retired'});
  stores.acc_training_obligations.push({...stores.acc_training_obligations[0], id: 12, course_id: 2});
  const evidence = capture(stores);
  fs.writeFileSync(source, JSON.stringify(evidence));
  const retained = retainTrainingInspectionEvidence(source, directory);
  assert.equal(fs.readFileSync(retained, 'utf8'), fs.readFileSync(source, 'utf8'));
  generateTrainingMatrix(directory, directory);
  const matrix = fs.readFileSync(path.join(directory, '15-training-matrix.md'), 'utf8');
  assert.match(matrix, /2 assigned obligations.*1 withdrawn obligations/);
  assert.match(matrix, /\| 10 \| coordinator \| GCP-101 \| 2.0 \| 4 \| Pass and independent verification recorded \| Verified after due time \|/);
  assert.match(matrix, /\| 12 \| coordinator \| Retired \| 2.0 \| 4 \| Inactive course/);
  assert.match(matrix, /Current duty readiness: unverified/);
  assert.match(matrix, /Gaps reported by the training module:\*\* Synthetic gap/);
  assert.ok(matrix.includes(evidence.evidenceHash));
});

test('training matrix distinguishes missing, expired, stale and inconsistent records using the database cutoff', t => {
  const cases: Array<[string, (stores: ReturnType<typeof trainingStores>) => void]> = [
    ['Legacy completion summary only', s => { s.acc_training_records[0].assessment_cycle_id = null; s.acc_training_records[0].assessment_receipt = null; }],
    ['Learner record for another revision', s => { s.acc_training_records[0].content_revision = 2; }],
    ['Assignment superseded by course revision', s => { s.acc_training_courses[0].version = '3.0'; }],
    ['Expired at capture', s => { s.acc_training_records[0].expiration_date = '2026-10-21T10:00:00Z'; }],
    ['Pass recorded, verification pending', s => { s.acc_training_records[0].verified_by = null; s.acc_training_records[0].verified_at = null; }],
    ['Independent verification evidence inconsistent', s => { s.acc_training_records[0].verified_by = 100; }],
    ['Independent verification evidence inconsistent', s => { s.acc_training_records[0].verified_at = '2026-10-21T10:00:00.500Z'; }],
    ['Independent verification evidence inconsistent', s => { s.acc_training_records[0].verified_at = '2026-10-01T10:00:00Z'; }],
    ['Referenced assessment attempt missing', s => { s.acc_training_record_history = []; }],
    ['Assessment receipt conflicts with learner record', s => { s.acc_training_records[0].score = 94; }],
    ['Assessment receipt conflicts with learner record', s => { s.acc_training_record_history[0].user_id = 222; }],
    ['No learner record retained', s => { s.acc_training_records = []; }],
    ['Completion evidence inconsistent', s => { s.acc_training_records[0].expiration_date = 'unknown'; }],
  ];
  const directory = workspace(t);
  for (const [reason, mutate] of cases) {
    const stores = trainingStores(); mutate(stores);
    const source: TrainingEvidenceSource = {read: () => JSON.stringify(capture(stores))};
    generateTrainingMatrix(directory, directory, source);
    const output = fs.readFileSync(path.join(directory, '15-training-matrix.md'), 'utf8');
    assert.ok(output.includes(`| ${reason} |`), reason);
    assert.doesNotMatch(output, /\| Pass and independent verification recorded \|/);
  }
});

test('internally contradictory retained grades cannot qualify a learner even when all evidence hashes match', t => {
  const directory = workspace(t);
  for (const inconsistent of ['score', 'options', 'answer', 'requestHash', 'question']) {
    const stores = trainingStores(), record = stores.acc_training_records[0], event = stores.acc_training_record_history[0];
    const {hash: _, ...receipt} = event.assessment as FixtureRow;
    const [grade] = receipt.grades as FixtureRow[];
    if (inconsistent === 'score') { (receipt.result as FixtureRow).score = 90; record.score = 90; }
    if (inconsistent === 'options') grade.correctOptions = [1];
    if (inconsistent === 'answer') (receipt.answers as FixtureRow[])[0].selectedOptions = [1];
    if (inconsistent === 'question') grade.questionId = 3;
    if (inconsistent === 'requestHash') receipt.requestHash = event.request_hash = 'a'.repeat(64);
    const hash = fixtureDigest(receipt);
    event.assessment = {...receipt, hash};
    (record.assessment_receipt as FixtureRow).hash = hash;
    generateTrainingMatrix(directory, directory, {read: () => JSON.stringify(capture(stores))});
    assert.match(fs.readFileSync(path.join(directory, '15-training-matrix.md'), 'utf8'), /Assessment receipt conflicts with learner record/);
  }
});

test('training matrix refuses mismatched census, table, body, row and duplicate identities', t => {
  const tamper = capture();
  tamper.tables[0].rows[0].nativeJson = '{}';
  assert.throws(() => verifyTrainingInspectionEvidence(JSON.stringify(tamper), 'tampered'), /differs from its SHA-256/);
  const changed = capture();
  changed.tables[0].rows.reverse();
  assert.throws(() => verifyTrainingInspectionEvidence(JSON.stringify(changed), 'order'), /content hash differs/);
  assert.throws(() => verifyTrainingInspectionEvidence(JSON.stringify({...capture(), capturedAt: '2026-10-21T09:59:00Z'}), 'replaced cutoff'), /evidence hash differs/);
  assert.throws(() => verifyTrainingInspectionEvidence(JSON.stringify({...capture(), complete: false}), 'partial'), /not a complete/);
  const incomplete = trainingStores(); delete incomplete.acc_training_material_events;
  assert.throws(() => verifyTrainingInspectionEvidence(JSON.stringify(capture(incomplete)), 'absent table'), /not a complete/);
  const dir = workspace(t), repeated = trainingStores(); repeated.acc_training_records.push({...repeated.acc_training_records[0], id: 30});
  assert.throws(() => generateTrainingMatrix(dir, dir, { read: () => JSON.stringify(capture(repeated)) }), /duplicate learner\/course/);
});

test('segmented native inspection evidence retains its manifest and refuses missing, reordered or changed bytes', t => {
  const dir=workspace(t);
  const source=path.join(__dirname,'fixtures','training-inspection-package-v2.synthetic.json');
  const original=fs.readFileSync(source,'utf8');
  const packet=JSON.parse(original);
  const retained=retainTrainingInspectionEvidence(source,dir);
  assert.equal(fs.readFileSync(retained,'utf8'),original);
  generateTrainingMatrix(dir,dir);
  const report=fs.readFileSync(path.join(dir,'15-training-matrix.md'),'utf8');
  assert.match(report,/training-inspection-evidence\/2/);
  assert.ok(report.includes(packet.manifest.manifestHash));
  assert.match(report,/acc_training_decision_signatures \(0\)/);
  assert.match(report,/acc_training_effort_intervals \(0\)/);
  for (const change of ['reorder','omit','row','other-manifest']) {
    const v=JSON.parse(original);
    if (change==='reorder') v.segments.reverse();
    if (change==='omit') v.segments.pop();
    if (change==='row') v.segments.find((s: {count:number})=>s.count).rows[0].nativeJson='{"id":88}';
    if (change==='other-manifest') v.segments[0].manifestHash='0'.repeat(64);
    assert.throws(()=>verifyTrainingInspectionEvidence(JSON.stringify(v),'fixture'),/invalid segmented/);
  }
});

test('capture cutoff cannot exceed the review clock and an overdue newer assignment never inherits the expired former completion',t=>{
  const source=capture();
  assert.throws(()=>verifyTrainingInspectionEvidence(JSON.stringify(source),'fixture',new Date('2026-10-21T09:59:00Z')),/complete/);
  const stores=trainingStores(),r=stores.acc_training_records[0];
  r.content_revision=3; r.course_version='1.0'; r.expiration_date='2026-09-01T00:00:00Z';
  const dir=workspace(t);
  generateTrainingMatrix(dir,dir,{read:()=>JSON.stringify(capture(stores))});
  const matrix=fs.readFileSync(path.join(dir,'15-training-matrix.md'),'utf8');
  assert.match(matrix,/Learner record for another revision \| Past due time, no qualifying record/);
  assert.match(matrix,/Observation lag after capture/);
});

test('retained grader version determines the 23-of-40 rounding boundary',t=>{
  const dir=workspace(t);
  for (const [grader,score,consistent] of [['exact-option-set/1',57,true],['exact-option-set/1',58,false],
    ['exact-option-set/2',58,true],['exact-option-set/2',57,false]] as const) {
    const stores=trainingStores(),event=stores.acc_training_record_history[0],record=stores.acc_training_records[0];
    const {hash:_,...receipt}=event.assessment as FixtureRow;
    const grades=Array.from({length:40},(_,i)=>({questionId:i+1,selectedOptions:[i<23?0:1],correctOptions:[0],correct:i<23}));
    const answers=grades.map(({questionId,selectedOptions})=>({questionId,selectedOptions}));
    receipt.grader=grader; receipt.grades=grades; receipt.answers=answers;
    receipt.requestHash=event.request_hash=fixtureDigest({schemaVersion:'training-quiz-request/1',userId:receipt.actorUserId,courseId:receipt.courseId,
      contentRevision:receipt.contentRevision,recordId:receipt.recordId,cycleId:receipt.cycleId,requestId:receipt.requestId,answers});
    Object.assign(receipt.result as FixtureRow,{correctAnswers:23,totalQuestions:40,score});
    record.score=score; stores.acc_training_courses[0].passing_score=50;
    const hash=fixtureDigest(receipt); event.assessment={...receipt,hash}; (record.assessment_receipt as FixtureRow).hash=hash;
    generateTrainingMatrix(dir,dir,{read:()=>JSON.stringify(capture(stores))});
    assert.equal(fs.readFileSync(path.join(dir,'15-training-matrix.md'),'utf8').includes('| Pass and independent verification recorded |'),consistent);
  }
});

test('the tests-live mapping is read into the traceability matrix and names existing scripts', t => {
  const directory = workspace(t);
  const testsLive = resolveTestsLiveRoot(defaultWorkspaceRoot());
  generateTraceability(directory, defaultWorkspaceRoot());
  const trace = fs.readFileSync(path.join(directory, '06-traceability-matrix.md'), 'utf8');
  assert.match(trace, /## Live Workflow Script Coverage/);
  assert.match(trace, /they are not execution evidence/);
  for (const mapping of TESTS_LIVE_MAPPINGS) assert.ok(trace.includes(mapping.scriptPath), mapping.scriptPath);
  if (testsLive) {
    assert.doesNotMatch(trace, /\(missing\)/);
    for (const mapping of TESTS_LIVE_MAPPINGS) assert.ok(fs.existsSync(path.join(testsLive, mapping.scriptPath)), mapping.scriptPath);
  }
});
