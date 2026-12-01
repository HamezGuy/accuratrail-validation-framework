import { IQ_CASE_IDS, PQ_CASE_IDS } from '../../config/qualification-case-ids';
import { OQ_CASE_IDS } from '../../config/oq-case-registry';
import { canonicalJson, currentEvidenceMarking, DEVELOPMENT_RUN_NOTICE, REGISTRY_CASE_ID, RUN_INTERRUPTED, type EvidenceCategory, type EvidenceResult } from '../../runners/evidence-capture';
import { currentReleaseIdentity, observedComponentTuple, releaseStamp } from '../../runners/release-identity';

export const EXPECTED_CASES: Partial<Record<EvidenceCategory, readonly string[]>> = {iq:IQ_CASE_IDS,oq:OQ_CASE_IDS,pq:['PQ-000',...PQ_CASE_IDS]};
export function caseState(row: EvidenceResult): 'passed' | 'failed' | 'pending' {
  if (row.captureError !== undefined || ['IQ_CHECK_ERROR','DEPLOYMENT_IDENTITY_CONFLICT','SOURCE_NOT_RELEASE_UNDER_TEST','SOURCE_FILE_MODIFIED'].includes(row.outcomeCode ?? '')
    || row.testCaseId.endsWith('-RUN-INTERRUPTED')) return 'failed';
  if (row.method === 'MANUAL') return 'pending';
  if (!row.passed && !REGISTRY_CASE_ID.test(row.testCaseId) && !row.outcomeCode) return 'failed';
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

/** The run marks its top-level records. Derived cases can also cite records already marked at source. */
export function restrictedEvidence(rows: readonly EvidenceResult[]): string[] {
  if (!rows.length) return [];
  const run = currentEvidenceMarking();
  let development = run?.retained === false;
  let synthetic = run?.synthetic === true;
  let sourceUnverified = false;
  const stamps = new Set<string>();
  const pending = [...rows];
  const seen = new Set<EvidenceResult>();
  while (pending.length) {
    const row = pending.pop()!;
    if (!row || seen.has(row)) continue;
    seen.add(row);
    if (row.releaseUnderTest) stamps.add(canonicalJson(row.releaseUnderTest, 'supporting release stamp'));
    if (typeof row.responseBody === 'object' && row.responseBody !== null && 'sourceBinding' in row.responseBody) {
      sourceUnverified ||= (row.responseBody as {sourceBinding?:{verified?:boolean}}).sourceBinding?.verified !== true;
    }
    development ||= row.retention === DEVELOPMENT_RUN_NOTICE;
    synthetic ||= row.synthetic === true;
    if (Array.isArray(row.relatedEvidence)) {
      for (const related of row.relatedEvidence) pending.push(related);
    }
  }
  const reasons: string[] = [];
  const target = currentReleaseIdentity();
  if (target) stamps.add(canonicalJson(releaseStamp(target),'selected release'));
  if (stamps.size > 1) reasons.push('Conflicting release identities in supporting exchanges');
  if (target && (!target.framework.commit || target.framework.dirty !== false)) reasons.push('Framework checkout is dirty or unavailable');
  if (observedComponentTuple(target) !== 'matched') reasons.push('Declared release tuple is unconfirmed at the target');
  if (sourceUnverified) reasons.push('Source-to-release binding unverified');
  if (development) reasons.push(DEVELOPMENT_RUN_NOTICE);
  if (synthetic) reasons.push('Synthetic engineering evidence requires separate release qualification');
  return reasons;
}

export function qualificationCensus(category: EvidenceCategory, rows: readonly EvidenceResult[]) {
  const required=EXPECTED_CASES[category];
  if (!required) return undefined;
  const byId=new Map(rows.map(row=>[row.testCaseId,row]));
  const present=required.flatMap(id=>byId.has(id)?[byId.get(id)!]:[]);
  const passed=present.filter(row=>caseState(row)==='passed').length;
  const failed=present.filter(row=>caseState(row)==='failed').length;
  return {required:required.length, recorded:present.length, passed, failed, pending:required.length-passed-failed,
    bookkeeping:rows.filter(row=>!REGISTRY_CASE_ID.test(row.testCaseId)).length,
    restrictions:restrictedEvidence(rows)};
}

