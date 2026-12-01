import * as fs from 'node:fs';
import * as path from 'node:path';
import { OQ_CASE_IDS, OQ_NOT_AUTOMATED, OQ_SUITES, oqSuiteCaseIds } from '../config/oq-case-registry';
import { canonicalJson, currentEvidenceMarking, DEVELOPMENT_RUN_NOTICE, loadEvidence, RUN_INTERRUPTED, type EvidenceCategory, type EvidenceResult } from '../runners/evidence-capture';
import { IQ_CASE_IDS, PQ_CASE_IDS } from '../config/qualification-case-ids';
import { currentReleaseIdentity, releaseStamp } from '../runners/release-identity';
import { PART11_MAPPINGS } from './helpers/compliance-mapping';
import { approvalBlock, documentHeader, hr, markdownTable, section, tableOfContents } from './helpers/markdown-writer';

const DOC_DATE = new Date().toISOString().split('T')[0];
const DOC_YEAR = new Date().getFullYear();
const sources = { IQ: 'iq', OQ: 'oq', PQ: 'pq', SEC: 'security', DR: 'dr' } as const;

/** The checklist reads qualification evidence and document presence. Governance decisions are held by the eTMF. */
export interface ReleaseGateEvidenceSource {
  records(category: EvidenceCategory): readonly EvidenceResult[];
  hasDocument(filename: string): boolean;
}

interface Gate {
  item: string;
  reference: string;
  cases?: readonly string[];
  wholeRun?: EvidenceCategory;
  document?: string;
  review?: string;
}

function part11Cases(...sections: string[]): string[] {
  return [...new Set(sections.flatMap(id => {
    const mapping = PART11_MAPPINGS.find(entry => entry.section === id);
    if (!mapping?.testCaseIds.length) throw new Error(`No test mapping for Part 11 section ${id}`);
    return mapping.testCaseIds;
  }))];
}

function oqSuite(number: number): string[] {
  const suite = OQ_SUITES.find(entry => entry.suite === number);
  if (!suite) throw new Error(`No OQ suite ${number} in the protocol registry`);
  return oqSuiteCaseIds(suite);
}

const uniqueCases = (...lists: readonly (readonly string[])[]): string[] => [...new Set(lists.flat())];
const gates: readonly Gate[] = [
  { item: 'Regulatory scope documented', document: '01-applicability-assessment.md', reference: 'Approved intended use, boundaries and applicability', review: 'QA scope review' },
  { item: 'Validation Plan approved', document: '02-validation-plan.md', reference: 'Controlled plan approval', review: 'Plan approval' },
  { item: 'User Requirements approved', document: '03-user-requirements-spec.md', reference: 'Controlled requirements approval', review: 'URS approval' },
  { item: 'Functional Requirements approved', document: '04-functional-requirements-spec.md', reference: 'Controlled specification approval', review: 'FRS approval' },
  { item: 'Risk Assessment approved', document: '05-risk-assessment.md', reference: 'Controlled risk assessment approval', review: 'Risk assessment approval' },
  { item: 'Traceability Matrix complete', document: '06-traceability-matrix.md', reference: 'Disposition of every applicable requirement and test', review: 'Traceability review' },
  { item: 'IQ passed', reference: '07-iq-protocol.md and the IQ case registry', cases: IQ_CASE_IDS, wholeRun: 'iq' },
  { item: 'OQ passed', reference: '08-oq-protocol.md and the OQ case registry', cases: OQ_CASE_IDS, wholeRun: 'oq',
    review: `Separate execution and QA disposition for ${[...OQ_NOT_AUTOMATED].join(', ')} and applicable manual cases` },
  { item: 'PQ/UAT passed', reference: '09-pq-protocol.md, native PQ and witnessed manual/UI protocol', cases: ['PQ-000', ...PQ_CASE_IDS], wholeRun: 'pq',
    review: 'PQM-001 through PQM-022 and signed intended-use UAT or approved scope dispositions' },
  { item: 'Critical/High deviations closed', document: '10-deviation-log.md', reference: 'Controlled deviation log and dispositions', review: 'QA deviation disposition' },
  { item: 'CAPA records closed (if any)', document: '11-capa-records.md', reference: 'Approved closure and effectiveness records', review: 'QA CAPA disposition' },
  { item: 'Audit trails tested', reference: 'OQ audit suite, signature and correction audits, and §11.10(e) checks',
    cases: uniqueCases(oqSuite(3), ['OQ-042', 'OQ-044'], part11Cases('11.10(e)')) },
  { item: 'Access controls tested', reference: 'OQ authentication and access suites and §11.10(d), (g) checks',
    cases: uniqueCases(oqSuite(1), oqSuite(2), part11Cases('11.10(d)', '11.10(g)')) },
  { item: 'E-signatures tested', reference: 'OQ signature suite, manifestation, linkage, signer identity and authentication',
    cases: uniqueCases(oqSuite(4), part11Cases('11.50', '11.70', '11.100', '11.200')) },
  { item: 'Record export tested', reference: 'Audit CSV, data CSV, printed record and native source-row readback', cases: [...part11Cases('11.10(b)'), 'PQ-035'] },
  { item: 'Backup/restore tested', reference: '09-pq-protocol.md (PQM-021, PQM-022) and DR-005', wholeRun: 'dr',
    review: 'Witnessed backup and restore, reconciliation against the source and QA review of the recovery evidence' },
  { item: 'HIPAA safeguards documented', document: '14-hipaa-assessment.md', reference: 'Reviewed safeguards and applicability', review: 'Safeguard review' },
  { item: 'Required SOPs approved', document: '13-sop-gap-analysis.md', reference: 'Effective controlled SOP revisions', review: 'SOP approval and gap closure' },
  { item: 'Required training complete', document: '15-training-matrix.md', reference: 'Current qualification for required personnel and duties', review: 'Training census and qualification review' },
  { item: 'Validation Summary Report approved', document: '12-validation-summary.md', reference: 'QA approval bound to the release package', review: 'Summary approval' },
  { item: 'Production release under change control', reference: 'SOP-005 change record for this release', review: 'Authorized change and disposition' },
  { item: 'Part 11 technical control suite tested', reference: 'OQ suite 7 and its separate execution records', cases: oqSuite(7),
    review: `Separate execution and QA disposition for ${[...OQ_NOT_AUTOMATED].join(', ')}` },
  { item: 'Security testing passed', reference: 'Security protocol SEC-001 through SEC-010', wholeRun: 'security',
    cases: Array.from({ length: 10 }, (_, index) => `SEC-${String(index + 1).padStart(3, '0')}`),
    review: 'Witnessed SEC-002 browser verification' },
  { item: 'Password controls verified (expiration, history, lockout)', reference: 'Mapped §11.300 checks and OQ-056 password-age observation', cases: [...part11Cases('11.300'), 'OQ-056'],
    review: 'Evidence that expiry is enforced at the configured boundary' },
];

type GateStatus = 'PASS' | 'FAIL' | 'Incomplete' | 'Pending';
interface GateResult { status: GateStatus; detail: string }
interface QualificationEvidence {
  byCase: Map<string, EvidenceResult>;
  byCategory: Map<EvidenceCategory, readonly EvidenceResult[]>;
  releaseConflict: boolean;
}

export function caseState(row: EvidenceResult): 'passed' | 'failed' | 'pending' {
  if (row.captureError !== undefined || row.outcomeCode === 'IQ_CHECK_ERROR' || row.testCaseId.endsWith('-RUN-INTERRUPTED')) return 'failed';
  if (row.method === 'MANUAL') return 'pending';
  // Negative authorization checks can legitimately pass at 401/403. An absent HTTP response cannot.
  if (/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/i.test(row.method)
    && (!Number.isInteger(row.responseStatus) || row.responseStatus < 100 || row.responseStatus > 599)) return 'failed';
  if (row.method === 'CONTRACT') {
    if (row.outcomeCode === RUN_INTERRUPTED || row.outcomeCode === 'OQ_SUITE_NOT_SELECTED') return 'pending';
    // TA3 stamps CONTRACT and a reason when a request could not reach the intended check.
    if (!row.passed && !row.outcomeCode && row.responseStatus >= 400) return 'failed';
    if (!row.passed || row.responseStatus === 0 && row.responseBody === null) return 'pending';
  }
  return row.passed ? 'passed' : 'failed';
}

function readQualification(source: ReleaseGateEvidenceSource): QualificationEvidence {
  const byCase = new Map<string, EvidenceResult>();
  const byCategory = new Map<EvidenceCategory, readonly EvidenceResult[]>();
  const releases = new Set<string>();
  const target = currentReleaseIdentity();
  if (target) releases.add(canonicalJson(releaseStamp(target), 'release stamp'));
  for (const [prefix, category] of Object.entries(sources)) {
    const records = source.records(category);
    byCategory.set(category, records);
    for (const record of records) {
      // Supplemental and legacy records (such as PQM-021 in pq) may accompany a runner category.
      const recordedPrefix = record.testCaseId.split('-')[0];
      if (Object.prototype.hasOwnProperty.call(sources, recordedPrefix) && recordedPrefix !== prefix) {
        throw new Error(`Case ${record.testCaseId} belongs outside ${category} evidence.`);
      }
      if (byCase.has(record.testCaseId)) throw new Error(`Duplicate qualification test case: ${record.testCaseId}`);
      byCase.set(record.testCaseId, record);
      if (record.releaseUnderTest) releases.add(canonicalJson(record.releaseUnderTest, 'release stamp'));
    }
  }
  return { byCase, byCategory, releaseConflict: releases.size > 1 };
}

/** The run marks its top-level records. Derived cases can also cite records already marked at source. */
function restrictedEvidence(rows: readonly EvidenceResult[]): string[] {
  if (!rows.length) return [];
  const run = currentEvidenceMarking();
  let development = run?.retained === false;
  let synthetic = run?.synthetic === true;
  const stamps = new Set<string>();
  const pending = [...rows];
  const seen = new Set<EvidenceResult>();
  while (pending.length) {
    const row = pending.pop()!;
    if (!row || seen.has(row)) continue;
    seen.add(row);
    if (row.releaseUnderTest) stamps.add(canonicalJson(row.releaseUnderTest, 'supporting release stamp'));
    development ||= row.retention === DEVELOPMENT_RUN_NOTICE;
    synthetic ||= row.synthetic === true;
    if (Array.isArray(row.relatedEvidence)) {
      for (const related of row.relatedEvidence) pending.push(related);
    }
  }
  const reasons: string[] = [];
  if (stamps.size > 1) reasons.push('Conflicting release identities in supporting exchanges');
  if (currentReleaseIdentity()?.framework.dirty === true) reasons.push('Framework checkout has uncommitted changes');
  if (development) reasons.push(DEVELOPMENT_RUN_NOTICE);
  if (synthetic) reasons.push('Synthetic engineering evidence requires separate release qualification');
  return reasons;
}

function evaluate(gate: Gate, source: ReleaseGateEvidenceSource, evidence: QualificationEvidence): GateResult {
  const ids = gate.cases ?? [];
  const detail: string[] = [];
  let passed = 0;
  const failures: string[] = [];
  const outstanding: string[] = [];
  let missingStamp = false;
  const requiredRows: EvidenceResult[] = [];
  for (const id of ids) {
    const row = evidence.byCase.get(id);
    if (row) requiredRows.push(row);
    const state = row && caseState(row);
    if (row && state === 'passed') {
      passed++;
      if (!row.releaseUnderTest) missingStamp = true;
    } else if (!row || state === 'pending') {
      outstanding.push(id);
    } else {
      failures.push(id);
    }
  }
  // A complete case census still cannot clear a failed setup, session, cleanup or interrupted run.
  const runRows = gate.wholeRun && evidence.byCategory.get(gate.wholeRun);
  for (const row of runRows ?? []) {
    if (ids.includes(row.testCaseId)) continue;
    const state = caseState(row);
    if (state === 'failed') failures.push(row.testCaseId);
    if (state === 'pending') outstanding.push(row.testCaseId);
  }
  const restrictions = restrictedEvidence(runRows ?? requiredRows);
  if (ids.length) detail.push(`${passed} of ${ids.length} required runner cases passed`);
  if (failures.length) detail.push(`Failed: ${failures.join(', ')}`);
  if (outstanding.length) detail.push(`${outstanding.length} missing, unexecuted or awaiting manual evidence`);
  if (missingStamp) detail.push('Release identity missing on passing evidence');
  if (evidence.releaseConflict && ids.length) detail.push('Conflicting release or framework identities');
  detail.push(...restrictions);
  if (gate.document) detail.push(source.hasDocument(gate.document) ? 'Document generated' : 'Document missing');
  if (gate.review) detail.push(`${gate.review} requires controlled evidence`);
  let status: GateStatus = 'PASS';
  if (failures.length) status = 'FAIL';
  else if (outstanding.length || missingStamp || restrictions.length || evidence.releaseConflict && ids.length) status = passed ? 'Incomplete' : 'Pending';
  else if (gate.review) status = 'Pending';
  return { status, detail: detail.join('. ') };
}

export function generate(outputDir: string, _workspaceRoot: string, source: ReleaseGateEvidenceSource = {
  records: category => loadEvidence(outputDir, category),
  hasDocument: file => fs.existsSync(path.join(outputDir, file)),
}): void {
  const evidence = readQualification(source);
  const results = gates.map(gate => evaluate(gate, source, evidence));
  let content = documentHeader({
    title: 'Release Gate Checklist', documentId: `RGC-${DOC_YEAR}-001`, version: '1.0', date: DOC_DATE,
    system: 'AccuraTrial Electronic Data Capture System', classification: 'Confidential — Regulatory',
  });
  content += tableOfContents(['Purpose', 'Release Gate Checklist', 'Release Decision', 'Approval Signatures'].map(title => ({ level: 1, title }))) + '\n' + hr();
  content += section(2, 'Purpose');
  content += 'QA uses this checklist to review the declared release and its intended uses. A test gate passes when its required cases have passing release evidence for the same release. Development runs and captures marked as synthetic engineering evidence can show passing tests while the release gate stays open. The full protocol census includes suites omitted from a run. QA records justified exclusions, witnessed manual results, deviations, risk acceptances and approvals in the controlled release record.\n\n';
  content += section(2, 'Release Gate Checklist');
  content += markdownTable(['#', 'Gate Item', 'Status', 'Evidence / Reference', 'Release-Blocking?'], gates.map((gate, index) => [
    String(index + 1), gate.item, results[index].status,
    [gate.document, gate.reference, gate.cases && !gate.wholeRun ? gate.cases.join(', ') : '', results[index].detail].filter(Boolean).join('. '), '**Yes**',
  ]));
  content += '\n' + section(3, 'Gate Status Summary');
  const statuses: GateStatus[] = ['PASS', 'FAIL', 'Incomplete', 'Pending'];
  content += markdownTable(['Status', 'Count'], [
    ...statuses.map(status => [status, String(results.filter(result => result.status === status).length)]),
    ['Total Gate Items', String(gates.length)],
  ]);
  const open = results.filter(result => result.status !== 'PASS').length;
  content += `\n**Release disposition:** ${open} gate(s) require controlled disposition. QA records the decision for this package in the eTMF.\n\n`;
  content += hr() + section(2, 'Release Decision');
  content += 'Review each open gate against the approved plan. Record the case or requirement, evidence reference, reason, impact, responsible approver and date for every disposition. Record the authorized release decision, any conditions and the exact package manifest in the controlled change record and eTMF.\n\n';
  content += approvalBlock(['Quality Assurance Lead', 'Project Manager', 'System Owner']);
  content += '\n---\n*End of Document*\n';
  fs.writeFileSync(path.join(outputDir, '16-release-gate-checklist.md'), content);
}
