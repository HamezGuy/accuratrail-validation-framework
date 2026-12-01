import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { isTrainingInspectionPackage } from '@accura-trial/shared-types/training-inspection';
import { trainingAssessmentScore } from '@accura-trial/shared-types/training-assessment';
import { canonicalJson, isRecord, strictObject } from '../runners/evidence-capture';
import { e6r3 } from '../config/regulatory-scope';
import {
  documentHeader,
  markdownTable,
  section,
  approvalBlock,
  tableOfContents,
  hr,
} from './helpers/markdown-writer';

const DOC_DATE = new Date().toISOString().split('T')[0];
const DOC_YEAR = new Date().getFullYear();

/** Where the package retains the training module's own inspection capture. */
export const TRAINING_EVIDENCE_RELATIVE = path.join('evidence', 'training', 'training-inspection-evidence.json');

interface InspectionTable { table: string; count: number; contentHash?: string; rows: Array<{ nativeJson: string; sha256: string }> }

/** The fields of the training module's `training-inspection-evidence/1` this generator reads. */
interface TrainingInspectionEvidence {
  schemaVersion: 'training-inspection-evidence/1' | 'training-inspection-evidence/2';
  manifestHash?: string;
  nativeStudyId: number;
  scopes: Array<{ studyId: number; siteId?: number }>;
  capturedAt: string;
  observedAt: string;
  authorityHash: string;
  complete: true;
  tables: InspectionTable[];
  gaps: string[];
  limitations: string[];
  evidenceHash: string;
}

type Row = Record<string, unknown>;

/** V1 producer order. Each store participates in the capture hash, including empty stores. */
const inspectionTables = [
  'acc_training_obligations', 'acc_training_obligation_events', 'acc_training_impact_plans',
  'acc_training_impact_events', 'acc_training_courses', 'acc_training_slides', 'acc_training_questions',
  'acc_training_records', 'acc_training_record_history', 'acc_training_material_drafts',
  'acc_training_material_publications', 'acc_training_material_events', 'acc_training_audit_log',
];
const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown): string => sha(canonicalJson(value, 'training evidence'));
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const nonblank = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const instant = (value: unknown): number => typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d\d(?::?\d\d)?)$/i.test(value) ? Date.parse(value) : NaN;
const hash = (value: unknown): boolean => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uuid = (value: unknown): boolean => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
function assertEvidence(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new Error(reason);
}

/** Recheck the producer's V1 hash domains. A self-consistent file still needs authenticated origin custody. */
export function verifyTrainingInspectionEvidence(raw: string, source: string, now: Date = new Date()): TrainingInspectionEvidence {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`${source} is not JSON.`); }
  if (isRecord(parsed) && parsed.schemaVersion === 'training-inspection-package/2') {
    assertEvidence(isTrainingInspectionPackage(parsed), `${source}: invalid segmented training inspection manifest, scope, segment census or original bytes.`);
    assertEvidence(instant(parsed.manifest.observedAt) <= now.getTime(), 'Training inspection observation is in the future.');
    const tables = new Map<string, InspectionTable>();
    for (const segment of parsed.segments) {
      const table = tables.get(segment.table) ?? {table: segment.table, count: 0, rows: []};
      table.rows.push(...segment.rows);
      table.count += segment.count;
      tables.set(table.table, table);
    }
    return {...parsed.manifest, tables: [...tables.values()]};
  }
  const summary = ' is not a complete training-inspection-evidence/1 capture.';
  const bodyKeys = ['nativeStudyId','actorUserId','studyIds','scopes','capturedAt','authorityHash','complete','tables',
    'materialSources','sourceChecks','impactSources','impactChecks','originalPins','gaps','limitations'];
  const envelope = strictObject(parsed, source, [...bodyKeys, 'schemaVersion','nonce','observedAt','consistency','evidenceHash']);
  const evidence = parsed as TrainingInspectionEvidence;
  const capturedAt = instant(evidence.capturedAt), observedAt = instant(evidence.observedAt);
  assertEvidence(evidence.schemaVersion === 'training-inspection-evidence/1' && evidence.complete === true
    && envelope.consistency === 'training-snapshot-with-separate-native-observations'
    && typeof envelope.nonce === 'string' && /^[a-f0-9]{32}$/.test(envelope.nonce)
    && positive(evidence.nativeStudyId) && positive(envelope.actorUserId) && capturedAt <= observedAt && observedAt <= now.getTime()
    && hash(evidence.authorityHash) && hash(evidence.evidenceHash), source + summary);
  const ids = envelope.studyIds;
  assertEvidence(Array.isArray(ids) && ids.length > 0 && ids.length <= 500 && ids.every(positive)
    && ids.includes(evidence.nativeStudyId) && new Set(ids).size === ids.length && Array.isArray(evidence.scopes)
    && evidence.scopes.length === ids.length && evidence.scopes.every((s,i) => isRecord(s) && positive(s.studyId)
      && (s.siteId === undefined || positive(s.siteId)) && (s.siteId ?? s.studyId) === ids[i]), source + summary);
  for (const key of ['materialSources','sourceChecks','impactSources','impactChecks','originalPins','gaps','limitations']) {
    assertEvidence(Array.isArray(envelope[key]), source + summary);
  }
  assertEvidence((envelope.materialSources as unknown[]).length === (envelope.sourceChecks as unknown[]).length
    && (envelope.impactSources as unknown[]).length === (envelope.impactChecks as unknown[]).length
    && evidence.gaps.every(s => typeof s === 'string') && evidence.limitations.length > 0 && evidence.limitations.every(nonblank)
    && Array.isArray(evidence.tables) && evidence.tables.length === inspectionTables.length, source + summary);
  let bytes = 0, count = 0;
  for (const [i, table] of evidence.tables.entries()) {
    strictObject(table, source, ['table','count','contentHash','rows']);
    assertEvidence(table.table === inspectionTables[i] && Array.isArray(table.rows) && table.count === table.rows.length
      && table.count <= 10000, `${source}: inconsistent inspection store census at ${inspectionTables[i]}.`);
    count += table.count;
    for (const row of table.rows) {
      strictObject(row, source, ['nativeJson','sha256']);
      assertEvidence(typeof row.nativeJson === 'string' && sha(row.nativeJson) === row.sha256,
        `${source}: a ${table.table} row differs from its SHA-256.`);
      bytes += Buffer.byteLength(row.nativeJson);
      assertEvidence(count <= 100000 && bytes <= 16*1024*1024 && isRecord(JSON.parse(row.nativeJson)),
        `${source}: invalid inspection row or capture budget.`);
    }
    assertEvidence(table.contentHash === digest(table.rows), `${source}: ${table.table} content hash differs.`);
  }
  const body = Object.fromEntries(bodyKeys.map(key => [key, envelope[key]]));
  assertEvidence(digest(body) === evidence.evidenceHash, `${source}: training evidence hash differs.`);
  return evidence;
}

/** Copies a verified capture into the package so the matrix and its source travel together. */
export function retainTrainingInspectionEvidence(sourceFile: string, outputDir: string): string {
  const raw = fs.readFileSync(sourceFile, 'utf-8');
  verifyTrainingInspectionEvidence(raw, sourceFile);
  const target = path.join(outputDir, TRAINING_EVIDENCE_RELATIVE);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, raw, 'utf-8');
  return target;
}

function tableRows(evidence: TrainingInspectionEvidence, name: string): Row[] {
  return evidence.tables.filter(table => table.table === name)
    .flatMap(table => table.rows.map(row => JSON.parse(row.nativeJson) as Row));
}

const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

interface AssessmentStatus { description: string; verifiedAt?: number; unresolved?: boolean }
const pair = (learner: unknown, course: unknown): string => `${learner}/${course}`;

/** Check the arithmetic and links inside the producer's retained exact-option-set/1 receipt. */
function consistentGrades(receipt: Row, result: Row): boolean {
  if (!Array.isArray(receipt.answers) || !Array.isArray(receipt.grades) || receipt.grades.length === 0) return false;
  const answers = new Map<number, number[]>();
  const orderedOptions = (value: unknown): value is number[] => Array.isArray(value)
    && value.every((option, i) => Number.isSafeInteger(option) && option >= 0 && (!i || option > value[i - 1]));
  for (const answer of receipt.answers) {
    if (!isRecord(answer) || !positive(answer.questionId) || answers.has(answer.questionId) || !orderedOptions(answer.selectedOptions)) return false;
    answers.set(answer.questionId, answer.selectedOptions);
  }
  const ids = new Set<number>();
  let correct = 0;
  for (const grade of receipt.grades) {
    if (!isRecord(grade) || !positive(grade.questionId) || ids.has(grade.questionId)
      || !orderedOptions(grade.selectedOptions) || !orderedOptions(grade.correctOptions) || !grade.correctOptions.length) return false;
    ids.add(grade.questionId);
    if (digest(answers.get(grade.questionId) ?? []) !== digest(grade.selectedOptions)) return false;
    const matched = digest(grade.selectedOptions) === digest(grade.correctOptions);
    if (grade.correct !== matched) return false;
    if (matched) correct++;
  }
  const score = receipt.grader === 'exact-option-set/2' ? trainingAssessmentScore(correct,ids.size) : Math.round(correct / ids.size * 100);
  return [...answers.keys()].every(id => ids.has(id)) && result.correctAnswers === correct
    && result.totalQuestions === ids.size && result.score === score
    && receipt.requestHash === digest({schemaVersion: 'training-quiz-request/1', userId: receipt.actorUserId,
      courseId: receipt.courseId, contentRevision: receipt.contentRevision, recordId: receipt.recordId, cycleId: receipt.cycleId,
      requestId: receipt.requestId, answers: [...answers].sort(([a], [b]) => a - b).map(([questionId, selectedOptions]) => ({questionId, selectedOptions}))});
}

function uniqueIndex(rows: Row[], key: (row: Row) => unknown, label: string): Map<unknown, Row> {
  const entries = new Map<unknown, Row>();
  for (const row of rows) {
    const id = key(row);
    assertEvidence(id !== undefined && id !== null && !entries.has(id), `Missing or duplicate ${label} in training capture.`);
    entries.set(id, row);
  }
  return entries;
}

/** Summarize the training producer's recorded result. It owns grading and duty authorization. */
function assessmentStatus(obligation: Row, course: Row, record: Row | undefined, attempts: Map<unknown, Row>,
  cutoff: number): AssessmentStatus {
  const unclear = (description: string) => ({ description, unresolved: true });
  if (course.active === false) return { description: 'Inactive course' };
  if (course.active !== true || !positive(obligation.content_revision) || !positive(course.content_revision)
    || !nonblank(obligation.course_version) || !nonblank(course.version)) return unclear('Course revision evidence missing');
  if (course.version !== obligation.course_version || course.content_revision !== obligation.content_revision) {
    return { description: 'Assignment superseded by course revision' };
  }
  if (!record) return { description: 'No learner record retained' };
  if (!positive(record.content_revision) || !nonblank(record.course_version)) return unclear('Learner revision evidence missing');
  if (record.course_version !== obligation.course_version || record.content_revision !== obligation.content_revision) {
    return { description: 'Learner record for another revision' };
  }
  if (record.status === 'expired' || instant(record.expiration_date) <= cutoff) return { description: 'Expired at capture' };
  if (record.status === 'not_started' || record.status === 'in_progress') return { description: 'No completed assessment recorded' };
  const completed = instant(record.completed_at);
  if (record.status !== 'completed' || !positive(record.id) || !nonblank(record.certificate_number) || !(completed <= cutoff)
    || record.expiration_date !== null && !Number.isFinite(instant(record.expiration_date))) return unclear('Completion evidence inconsistent');
  const ref = record.assessment_receipt;
  if (!record.assessment_cycle_id && !ref) return unclear('Legacy completion summary only');
  if (!isRecord(ref) || !uuid(ref.id) || !uuid(ref.cycleId) || ref.cycleId !== record.assessment_cycle_id
    || !positive(ref.attemptNumber) || !hash(ref.hash)) return unclear('Assessment receipt reference incomplete');
  const event = attempts.get(ref.id);
  if (!event || !isRecord(event.assessment)) return unclear('Referenced assessment attempt missing');
  const {hash: receiptHash, ...receipt} = event.assessment;
  const result = receipt.result;
  if (event.record_id !== record.id || event.user_id !== obligation.user_id || event.course_id !== course.id
    || event.assessment_cycle_id !== ref.cycleId || receiptHash !== ref.hash || digest(receipt) !== receiptHash
    || receipt.schemaVersion !== 'training-assessment/1' || !['exact-option-set/1','exact-option-set/2'].includes(String(receipt.grader))
    || !uuid(receipt.requestId) || event.request_key !== receipt.requestId || !hash(receipt.requestHash) || event.request_hash !== receipt.requestHash
    || !hash(receipt.contentHash) || !hash(receipt.authorityFingerprint) || !(instant(receipt.startedAt) <= completed)
    || !Array.isArray(receipt.assignments) || !Array.isArray(receipt.answers) || !Array.isArray(receipt.grades)
    || receipt.actorUserId !== obligation.user_id || receipt.recordId !== record.id || receipt.courseId !== course.id
    || receipt.cycleId !== ref.cycleId || receipt.attemptNumber !== ref.attemptNumber || ref.attemptNumber !== record.attempts
    || receipt.contentRevision !== obligation.content_revision || receipt.courseVersion !== obligation.course_version
    || instant(receipt.assessedAt) !== completed || !isRecord(result) || result.passed !== true || !consistentGrades(receipt, result)
    || !positive(result.totalQuestions) || receipt.grades.length !== result.totalQuestions
    || !positive(result.correctAnswers) || result.correctAnswers > result.totalQuestions
    || typeof result.score !== 'number' || result.score !== record.score || typeof course.passing_score !== 'number'
    || !(result.score >= course.passing_score && result.score <= 100 && course.passing_score > 0)
    || result.certificateNumber !== record.certificate_number
    || !(result.expirationDate === null && record.expiration_date === null
      || instant(result.expirationDate) === instant(record.expiration_date))) return unclear('Assessment receipt conflicts with learner record');
  if (record.verified_by === null && record.verified_at === null) return { description: 'Pass recorded, verification pending' };
  const verifiedAt = instant(record.verified_at);
  if (!positive(record.verified_by) || record.verified_by === obligation.user_id || !(completed <= verifiedAt && verifiedAt <= cutoff)) {
    return unclear('Independent verification evidence inconsistent');
  }
  return { description: 'Pass and independent verification recorded', verifiedAt };
}

function buildModel(evidence: TrainingInspectionEvidence) {
  const allCourses = tableRows(evidence, 'acc_training_courses');
  const courses = allCourses.filter(course => course.active === true)
    .sort((a, b) => text(a.course_code).localeCompare(text(b.course_code)));
  const byCourse = uniqueIndex(allCourses, row => row.id, 'course');
  const obligations = tableRows(evidence, 'acc_training_obligations');
  uniqueIndex(obligations, row => row.id, 'obligation');
  const records = uniqueIndex(tableRows(evidence, 'acc_training_records'), row => pair(row.user_id, row.course_id), 'learner/course record');
  const history = tableRows(evidence, 'acc_training_record_history').filter(row => row.event_kind === 'quiz_attempt' && isRecord(row.assessment));
  const attempts = uniqueIndex(history, row => (row.assessment as Row).id, 'assessment receipt');
  const required = (course: Row): string[] => Array.isArray(course.required_for_roles) ? course.required_for_roles.map(text) : [];
  const roles = [...new Set([...courses.flatMap(required), ...obligations.map(row => text(row.role))])].filter(Boolean).sort();
  const cutoff = instant(evidence.capturedAt);
  const assigned = obligations.filter(row => row.status === 'assigned');
  const withdrawn = obligations.filter(row => row.status === 'withdrawn').length;
  assertEvidence(assigned.length + withdrawn === obligations.length, 'Unknown obligation status in training capture.');
  const status = assigned.map(row => {
    assertEvidence(positive(row.id) && positive(row.course_id) && positive(row.user_id) && nonblank(row.role)
      && isRecord(row.scope) && evidence.scopes.some(s => s.studyId === (row.scope as Row).studyId && s.siteId === (row.scope as Row).siteId),
      'Assigned training obligation has missing identity or falls outside captured scope.');
    const course = byCourse.get(row.course_id);
    assertEvidence(course, 'Course referenced by assigned obligation is absent from training capture.');
    const state = assessmentStatus(row, course, records.get(pair(row.user_id, row.course_id)), attempts, cutoff);
    const due = instant(row.due_at);
    let timing = 'Due time unavailable';
    if (Number.isFinite(due)) {
      if (state.verifiedAt !== undefined) timing = state.verifiedAt > due ? 'Verified after due time' : 'Verified by due time';
      else if (due >= cutoff) timing = 'Due at or after capture';
      else timing = state.unresolved ? 'Past due time, evidence unresolved' : 'Past due time, no qualifying record';
    }
    return [text(row.id), text(row.role), text(course.course_code), text(row.course_version) || 'Unknown',
      text(row.content_revision) || 'Unknown', state.description, timing];
  });
  return { evidence, courses, roles, status, withdrawn };
}

/** The filesystem implementation reads the copy retained in this package. Tests may supply an in-memory capture. */
export interface TrainingEvidenceSource { read(outputDir: string): string | undefined }
const retainedCapture: TrainingEvidenceSource = {
  read(outputDir) {
    try { return fs.readFileSync(path.join(outputDir, TRAINING_EVIDENCE_RELATIVE), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  },
};

const NO_EVIDENCE = 'No `training-inspection-evidence/1` capture was supplied to this package (pass `--training-evidence <file>` '
  + 'with a capture exported from the training module). Requirements, completion and verification are therefore not shown, '
  + 'and training qualification under 21 CFR 11.10(i) remains unverified for this package. Nothing here is assumed.\n\n';

export function generate(outputDir: string, _workspaceRoot: string, source: TrainingEvidenceSource = retainedCapture): void {
  const raw = source.read(outputDir);
  const model = raw === undefined ? undefined : buildModel(verifyTrainingInspectionEvidence(raw, TRAINING_EVIDENCE_RELATIVE));
  const toc = tableOfContents([
    { level: 1, title: 'Purpose' },
    { level: 1, title: 'Evidence Source' },
    { level: 1, title: 'Training Requirements by Role' },
    { level: 1, title: 'Obligation and Completion Status' },
    { level: 1, title: 'Training Delivery Methods' },
    { level: 1, title: 'Training Record Requirements' },
    { level: 1, title: 'Refresher Training Schedule' },
    { level: 1, title: 'Training Completion Template' },
    { level: 1, title: 'Approval Signatures' },
  ]);

  let content = '';

  content += documentHeader({
    title: 'Training Requirements Matrix',
    documentId: `TRN-${DOC_YEAR}-001`,
    version: '1.0',
    date: DOC_DATE,
    system: 'AccuraTrial Electronic Data Capture System',
    classification: 'Confidential — Regulatory',
  });

  content += toc + '\n';
  content += hr();

  // Section 1: Purpose
  content += section(2, 'Purpose');
  content += `This matrix supports review of personnel qualification under 21 CFR 11.10(i) and ${e6r3('training')}. `;
  content += 'The captured course catalog identifies role requirements within the retained scope. The obligation rows describe historical training records. An authorized reviewer determines whether a person is qualified for a particular duty.\n\n';
  content += hr();

  // Section 2: Evidence Source
  content += section(2, 'Evidence Source');
  if (!model) {
    content += NO_EVIDENCE;
  } else {
    const { evidence } = model;
    content += markdownTable(['Field', 'Value'], [
      ['Contract', evidence.schemaVersion],
      ['Retained file', TRAINING_EVIDENCE_RELATIVE.split(path.sep).join('/')],
      ['Native study', String(evidence.nativeStudyId)],
      ['Scopes', evidence.scopes.map(scope => `study ${scope.studyId}${scope.siteId ? ` site ${scope.siteId}` : ''}`).join('; ')],
      ['Captured at', evidence.capturedAt],
      ['Observed at', evidence.observedAt],
      ['Capture age at report generation (hours)', ((Date.now()-instant(evidence.capturedAt))/3600000).toFixed(2)],
      ['Observation lag after capture (seconds)', String((instant(evidence.observedAt)-instant(evidence.capturedAt))/1000)],
      ['Authority hash', evidence.authorityHash],
      ['Evidence hash (training module)', evidence.evidenceHash],
      ...(evidence.manifestHash ? [['Segment manifest hash (training module)', evidence.manifestHash]] : []),
      ['Tables', evidence.tables.map(table => `${table.table} (${table.count})`).join(', ')],
    ]);
    content += '\n';
    content += `**Gaps reported by the training module:** ${evidence.gaps.length ? evidence.gaps.join('; ') : 'none'}\n\n`;
    content += `**Limitations:** ${evidence.limitations.length ? evidence.limitations.join('; ') : 'none'}\n\n`;
  }
  content += hr();

  // Section 3: Training Requirements by Role
  content += section(2, 'Training Requirements by Role');
  if (!model) {
    content += NO_EVIDENCE;
  } else if (!model.courses.length || !model.roles.length) {
    content += 'The capture contains no active course or role requirement for this scope.\n\n';
  } else {
    content += '**Required** means the course lists the role in `required_for_roles`. Course version and regulatory ';
    content += 'reference are the training module\'s own values.\n\n';
    content += markdownTable(
      ['Role', ...model.courses.map(course => `${text(course.course_code)} v${text(course.version)}`)],
      model.roles.map(role => [`**${role}**`, ...model.courses.map(course =>
        (Array.isArray(course.required_for_roles) && course.required_for_roles.map(text).includes(role) ? 'Required' : 'Role not listed'))]),
    );
    content += '\n';
    content += markdownTable(['Course', 'Name', 'Regulatory Reference', 'Passing Score', 'Validity (days)'],
      model.courses.map(course => [text(course.course_code), text(course.course_name), text(course.regulatory_reference) || 'none',
        text(course.passing_score), text(course.validity_period_days) || 'Service default']));
    content += '\n';
  }
  content += hr();

  // Section 4: Obligation and Completion Status
  content += section(2, 'Obligation and Completion Status');
  if (!model) {
    content += NO_EVIDENCE;
  } else {
    content += `At the training database cutoff (${model.evidence.capturedAt}), the capture contained **${model.status.length} assigned obligations** and **${model.withdrawn} withdrawn obligations**. Each assigned obligation has one row, including assignments to inactive courses. A learner can hold multiple obligations.\n\n`;
    content += 'A recorded pass requires a matching assessment receipt, learner, course version, revision, certificate and validity period. Independent verification identifies a different person and a verification time between completion and capture. A late verification remains visible. Legacy summaries and conflicting records are unresolved.\n\n';
    content += '**Current duty readiness: unverified.** This file contains separate training and native observations. The denominator for all staff who need training, current role and duty eligibility, required signatures, current material applicability, and the adequacy of the curriculum require the authorized training service and reviewed policy. The file hashes establish byte consistency. Trace the source to the authenticated inspection export and release under review before using these observations.\n\n';
    if (model.status.length) content += markdownTable(['Obligation', 'Role', 'Course', 'Assigned version', 'Assigned revision', 'Evidence at capture', 'Timing at capture'], model.status);
    content += '\n';
  }
  content += hr();

  // Section 5: Training Delivery Methods
  content += section(2, 'Training Delivery Methods');
  content += 'Training may be delivered via the following methods:\n\n';

  content += markdownTable(
    ['Method', 'Description', 'Documentation'],
    [
      ['Instructor-Led (Live)', 'In-person or virtual instructor-led training session', 'Attendance roster, training materials, assessment results'],
      ['Self-Paced (Online)', 'Online training modules with knowledge assessment', 'Completion certificate, assessment score, completion timestamp'],
      ['On-the-Job (OJT)', 'Supervised hands-on training in a training environment', 'OJT checklist signed by trainer and trainee'],
      ['Document Review', 'Self-study review of SOPs and documentation with acknowledgment', 'Signed acknowledgment form with date'],
      ['Webinar/Recording', 'Recorded training session with assessment', 'Viewing confirmation, assessment results'],
    ],
  );
  content += '\n';
  content += hr();

  // Section 6: Training Record Requirements
  content += section(2, 'Training Record Requirements');
  content += 'The following information must be documented for each training event:\n\n';
  content += '1. **Trainee Information:** Full name, user ID, role, department/organization\n';
  content += '2. **Training Event:** Training topic, training module/course ID, delivery method\n';
  content += '3. **Completion Evidence:** Date of completion, assessment score (if applicable), pass/fail status\n';
  content += '4. **Trainer Information:** Trainer name and qualifications (for instructor-led training)\n';
  content += '5. **Acknowledgment:** Trainee signature or electronic confirmation of completion\n';
  content += '6. **Expiration:** Date when refresher training is due\n\n';

  content += section(3, 'Record Retention');
  content += 'Apply the approved retention schedule for the record type, applicable predicate rules, sponsor agreements and any legal hold. Record the governing authority, trigger, accountable owner and retrieval controls.\n\n';
  content += hr();

  // Section 7: Refresher Training Schedule
  content += section(2, 'Refresher Training Schedule');
  if (!model) {
    content += NO_EVIDENCE;
  } else {
    content += 'Refresher intervals are each course\'s validity period in the training module:\n\n';
    content += markdownTable(['Course', 'Validity (days)'],
      model.courses.map(course => [text(course.course_code), text(course.validity_period_days) || 'Service default']));
    content += '\n';
  }

  content += '**Additional Retraining Triggers:**\n\n';
  content += '- Security incident involving the trainee or their role\n';
  content += '- Repeated data quality issues or SOP non-compliance\n';
  content += '- Significant system changes affecting the user\'s workflow\n';
  content += '- Regulatory audit findings requiring remedial training\n';
  content += '- Extended absence (> 90 days) from system use\n\n';
  content += hr();

  // Section 8: Training Completion Template
  content += section(2, 'Training Completion Template');
  content += 'Use the following template to record individual training completion outside the training module:\n\n';

  content += markdownTable(
    ['Field', 'Value'],
    [
      ['Trainee Name', '________________________'],
      ['User ID', '________________________'],
      ['Role', '________________________'],
      ['Organization / Site', '________________________'],
      ['Training Date', '____/____/________'],
    ],
  );
  content += '\n';

  content += section(3, 'Training Modules Completed');
  const templateCourses = model?.courses.map(course => text(course.course_code)) ?? [];
  content += markdownTable(
    ['#', 'Module/Course ID', 'Delivery Method', 'Assessment Score', 'Pass/Fail', 'Date Completed', 'Refresher Due'],
    (templateCourses.length ? templateCourses : ['', '', '']).map((code, index) =>
      [String(index + 1), code, '', '', '[ ] Pass / [ ] Fail', '', '']),
  );
  content += '\n';

  content += section(3, 'Acknowledgment');
  content += 'I acknowledge that I have completed the training modules listed above and understand my responsibilities ';
  content += 'for using the AccuraTrial EDC System in compliance with 21 CFR Part 11 and HIPAA requirements.\n\n';

  content += markdownTable(
    ['Role', 'Name', 'Signature', 'Date'],
    [
      ['Trainee', '_________________', '_________________', '____/____/____'],
      ['Trainer / Supervisor', '_________________', '_________________', '____/____/____'],
    ],
  );
  content += '\n';
  content += hr();

  // Approval Signatures
  content += approvalBlock([
    'Quality Assurance Lead',
    'Training Manager',
    'Project Manager',
  ]);

  content += '\n---\n*End of Document*\n';

  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, '15-training-matrix.md'), content);
}
