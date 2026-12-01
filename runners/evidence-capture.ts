import { qualificationFetch } from './qualification-transport';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'node:crypto';
import {
  currentReleaseIdentity, isReleaseStamp, releaseComponent, releaseComponentText, releaseStamp, RELEASE_COMPONENTS, type ReleaseStamp,
} from './release-identity';

export { SHA256_HEX } from './release-identity';

export interface EvidenceResult {
  testCaseId: string;
  timestamp: string;
  endpoint: string;
  method: string;
  requestBody?: unknown;
  requestHeaders?: Record<string, string>;
  responseStatus: number;
  responseHeaders?: Record<string, string>;
  responseBody: unknown;
  passed: boolean;
  notes: string;
  regulatoryRef?: string;
  testDescription?: string;
  acceptanceCriteria?: string;
  durationMs?: number;
  /** Transport, decoding, or validator failure; a status code alone cannot override it. */
  captureError?: string;
  /** Ordered command/readback exchanges for a multi-request qualification step. */
  relatedEvidence?: EvidenceResult[];
  /** The API, UI and core release (version 2: and training) the record was produced against (stamped by saveEvidence). */
  releaseUnderTest?: ReleaseStamp;
  /** Why a case failed or did not execute, as a fixed code (for example ENGINE_DISABLED); never free text. */
  outcomeCode?: string;
  /** Stamped by saveEvidence on every record of a synthetic run (VD-3); absent otherwise. */
  synthetic?: true;
  /** Stamped by saveEvidence on every record of a run that is not retained (`--no-retain`). */
  retention?: typeof DEVELOPMENT_RUN_NOTICE;
  /** The person who ran the CLI (generate.ts --executor), stamped by saveEvidence on every record
   * of a run that names one (IR-090); absent otherwise. Attribution only: it signs nothing (D-21). */
  executedBy?: string;
}

export const EVIDENCE_CATEGORIES = ['iq', 'oq', 'pq', 'security', 'dr', 'performance', 'benchmark', 'p13'] as const;
export type EvidenceCategory = typeof EVIDENCE_CATEGORIES[number];

/** An outcome code names a refusal or setup condition, for example FEATURE_ABSENT_AT_RELEASE. */
export const OUTCOME_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

/** A protocol case of a case registry: a prefix and three digits (IQ-001, OQ-206, PQ-012, PQT-005, SEC-003).
 * Every other row (OQ-AUTH, OQ-NATIVE-FIXTURE, PQ-LOGOUT, BENCHMARK-RECONSTRUCTION, P13-HTTP-...) is bookkeeping:
 * setup, a session, cleanup or an import step. */
export const REGISTRY_CASE_ID = /^[A-Z][A-Z0-9]*-\d{3}$/;

/** Registry cases counted apart from bookkeeping rows (IR-416), so a pass rate counts protocol cases only
 * and a bookkeeping row that did not pass is still shown. The category totals of a summary and of a
 * package manifest keep counting every row. */
export interface RegistryCounts {
  cases: number;
  passed: number;
  failed: number;
  bookkeeping: number;
  bookkeepingNotPassed: number;
}

export function registryCounts(results: ReadonlyArray<{ testCaseId: string; passed: boolean }>): RegistryCounts {
  const cases = results.filter(result => REGISTRY_CASE_ID.test(result.testCaseId));
  const bookkeeping = results.filter(result => !REGISTRY_CASE_ID.test(result.testCaseId));
  const passed = cases.filter(result => result.passed).length;
  return {
    cases: cases.length, passed, failed: cases.length - passed,
    bookkeeping: bookkeeping.length, bookkeepingNotPassed: bookkeeping.filter(result => !result.passed).length,
  };
}

/** "194 of 205 registry cases passed; 11 bookkeeping rows, 1 not passed". */
export function registryCountsText(counts: RegistryCounts): string {
  return `${counts.passed} of ${counts.cases} registry cases passed`
    + (counts.bookkeeping ? `; ${counts.bookkeeping} bookkeeping rows (setup, sessions, cleanup, import steps), ${counts.bookkeepingNotPassed} not passed` : '');
}

/** The name of the person who ran the CLI (--executor): 1 to 200 printable characters, with no
 * space at either end. It is not the account the runners sign in with (OQ_USERNAME). */
export const EXECUTOR_NAME = /^(?=\S)[^\p{C}\p{Zl}\p{Zp}]{1,200}(?<=\S)$/u;

/** The executor name, or a refusal naming `at`. */
export function checkExecutorName(value: unknown, at = '--executor'): string {
  if (typeof value !== 'string' || !EXECUTOR_NAME.test(value)) {
    throw new Error(`${at} names the person who ran the run: 1 to 200 printable characters, not starting or ending `
      + `with a space; got ${JSON.stringify(value)}.`);
  }
  return value;
}

/** Who executed the records, from their executedBy: the names, or "not recorded". */
export function executorText(records: ReadonlyArray<{ executedBy?: string }>): string {
  const names = [...new Set(records.flatMap(record => record.executedBy === undefined ? [] : [record.executedBy]))];
  if (!names.length) return 'not recorded';
  const unnamed = records.filter(record => record.executedBy === undefined).length;
  return `${names.join(', ')}${unnamed ? `; ${unnamed} record(s) name no executor` : ''}`;
}

/** Opens every record, summary and document of a synthetic run (VD-3, D-22). */
export const SYNTHETIC_NOTICE = 'SYNTHETIC ENGINEERING EVIDENCE. Synthetic data on a test stack. Not a real trial, not an approval.';
/** Opens every summary and document of a package admitted under the pilot's filed declared-public-data basis (D-LE-14),
 * so a package that is not synthetic is never read as a real trial's data. */
export const DECLARED_PUBLIC_DATA_NOTICE = 'DECLARED PUBLIC DATA. Public CDISCPILOT01 data with declared synthetic overlays on the testing estate, under the basis the QA owner filed. Not a real trial\'s participants, not an approval.';
/** Stated on every record and document of a run that is not retained in a sealed package. */
export const DEVELOPMENT_RUN_NOTICE = 'Development run: not retained, not validation evidence';

/** How the evidence and documents of this run are marked. Set once by the CLI
 * (through runners/evidence-package.ts) before anything is written; unset, as in
 * library calls and tests, nothing is stamped. */
export interface EvidenceMarking {
  /** Synthetic as computed by the package rule, never chosen. */
  synthetic: boolean;
  /** True inside a retained package; false for a development run. */
  retained: boolean;
  /** The --executor name; when set, saveEvidence stamps it on every record as executedBy. */
  executor?: string;
  /** True only for a package admitted under the pilot's filed declared-public-data basis (never with synthetic). */
  declaredPublicData?: boolean;
}

let marking: EvidenceMarking | undefined;

export function setEvidenceMarking(value: EvidenceMarking | undefined): void {
  marking = value;
}

export function currentEvidenceMarking(): EvidenceMarking | undefined {
  return marking;
}

/** The notices a document of this run opens with, in order. */
export function evidenceNotices(value: EvidenceMarking | undefined = marking): string[] {
  if (!value) return [];
  return [...(value.synthetic ? [SYNTHETIC_NOTICE] : []), ...(value.declaredPublicData ? [DECLARED_PUBLIC_DATA_NOTICE] : []),
    ...(value.retained ? [] : [DEVELOPMENT_RUN_NOTICE])];
}

/** The same notices as Markdown lines for the top of a document; empty when there is none. */
export function evidenceNoticeLines(value: EvidenceMarking | undefined = marking): string[] {
  const notices = evidenceNotices(value);
  return notices.length ? [...notices.flatMap((notice, index) => [...(index ? ['>'] : []), `> **${notice}**`]), ''] : [];
}

export interface CaptureOptions {
  testCaseId: string;
  method: string;
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
  baseUrl: string;
  timeoutMs?: number;
  /** Downloads retain complete bytes/text rather than the diagnostic preview. */
  responseFormat?: 'text' | 'binary';
  /** Scoped authority readers must not forward credentials through redirects. */
  redirect?: 'error';
  /** Optional wire-body limit for potentially large evidence attachments. */
  maxResponseBytes?: number;
  /** A multipart/form-data upload of one file (a retained original) instead of a JSON body;
   * the evidence keeps the file's name, type, byte count and SHA-256, never its bytes. */
  multipart?: { field: string; filename: string; contentType: string; bytes: Buffer };
}

/** Plain-object guard shared by every runner that inspects untyped API payloads. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when `target` is `base` or lies under it (case-insensitive on Windows, as path.relative is). Resolve links first
 * (fs.realpathSync) where a link must not count as inside. */
export function isWithin(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  return relative === '' || (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative));
}

/** True when `target` lies under `base` and is not `base` itself. */
export function isInside(base: string, target: string): boolean {
  return path.relative(base, target) !== '' && isWithin(base, target);
}

/** A key whose value is a credential (password, token, secret, API key, cookie or authorization). */
export function isCredentialKey(key: string): boolean {
  return /^(?:(?:current|new|old|confirm|signature)?password(?:hash)?|passwd|secret|clientsecret|accesstoken|refreshtoken|token|apikey|authorization|cookie|setcookie)$/i
    .test(key.replace(/[-_]/g, ''));
}

/** Remove credentials from retained evidence, preserving revision tokens and other identifiers. */
export function redactEvidenceSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactEvidenceSecrets);
  if (!isRecord(value) || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    isCredentialKey(key) ? '[redacted]' : redactEvidenceSecrets(item),
  ]));
}

function canonicalCheck(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }

/** A plain object holding every required member and no member outside required and
 * optional: the strict reading of the framework's own contracts (the package manifest,
 * the configuration declaration). `at` names the object in the refusal. */
export function strictObject(value: unknown, at: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  canonicalCheck(isRecord(value), `${at} must be an object`);
  const missing = required.filter(key => !Object.prototype.hasOwnProperty.call(value, key));
  canonicalCheck(!missing.length, `${at} lacks ${missing.join(', ')}`);
  const unknown = Object.keys(value).filter(key => !required.includes(key) && !optional.includes(key));
  canonicalCheck(!unknown.length, `${at} has unknown member ${unknown.join(', ')}`);
  return value;
}

/** Canonical JSON for hashing: object keys in the default string order (UTF-16
 * code units, never localeCompare), arrays in their order, exact JSON values.
 * Anything JSON cannot carry exactly (an unsafe integer, -0, undefined, a cycle,
 * a sparse array) is refused, never omitted or truncated. `subject` names the
 * value in the refusal. The activation-review/1 digest and the evidence package
 * hash both use it. */
export function canonicalJson(value: unknown, subject: string, ancestors = new Set<object>(), depth = 0): string {
  canonicalCheck(depth <= 200, `${subject} JSON exceeds the server canonicalization depth.`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    canonicalCheck(Number.isFinite(value) && !Object.is(value, -0) && (!Number.isInteger(value) || Number.isSafeInteger(value)),
      `${subject} contains a number requiring exact source custody.`);
    return JSON.stringify(value);
  }
  canonicalCheck(typeof value === 'object' && value !== null && !ancestors.has(value), `${subject} is not finite JSON data.`);
  const array = Array.isArray(value), descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors).filter(key => !(array && key === 'length'));
  canonicalCheck(keys.every(key => typeof key === 'string' && descriptors[key].enumerable && 'value' in descriptors[key]),
    `${subject} contains non-JSON properties.`);
  const names = keys as string[];
  canonicalCheck(!array || (names.length === value.length && names.every((key, index) => key === String(index))),
    `${subject} contains a sparse or extended array.`);
  ancestors.add(value);
  try {
    const parts = (array ? names : names.sort()).map(key => {
      const child = canonicalJson(descriptors[key].value, subject, ancestors, depth + 1);
      return array ? child : `${JSON.stringify(key)}:${child}`;
    });
    return array ? `[${parts.join(',')}]` : `{${parts.join(',')}}`;
  } finally { ancestors.delete(value); }
}

export function requireEvidenceResults(value: unknown, source: string): asserts value is EvidenceResult[] {
  if (!Array.isArray(value)) throw new Error(`Invalid evidence in ${source}: expected a result array`);
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (!isRecord(item)
      || typeof item.testCaseId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item.testCaseId)
      || typeof item.passed !== 'boolean'
      || typeof item.notes !== 'string'
      || typeof item.timestamp !== 'string'
      || typeof item.endpoint !== 'string'
      || typeof item.method !== 'string'
      || typeof item.responseStatus !== 'number' || !Number.isInteger(item.responseStatus)) {
      throw new Error(`Invalid evidence in ${source}: malformed result at index ${index}`);
    }
    if (item.method === 'MANUAL' && item.passed) {
      throw new Error(`Invalid evidence in ${source}: manual result cannot pass automatically`);
    }
    if (item.captureError !== undefined
      && (typeof item.captureError !== 'string' || item.passed)) {
      throw new Error(`Invalid evidence in ${source}: capture failure cannot pass`);
    }
    if (item.releaseUnderTest !== undefined && !isReleaseStamp(item.releaseUnderTest)) {
      throw new Error(`Invalid evidence in ${source}: malformed release identity at index ${index}`);
    }
    if ((item.outcomeCode !== undefined && (typeof item.outcomeCode !== 'string' || !OUTCOME_CODE.test(item.outcomeCode)))
      || (item.synthetic !== undefined && item.synthetic !== true)
      || (item.retention !== undefined && item.retention !== DEVELOPMENT_RUN_NOTICE)) {
      throw new Error(`Invalid evidence in ${source}: malformed outcome code or marking at index ${index}`);
    }
    if (item.executedBy !== undefined && (typeof item.executedBy !== 'string' || !EXECUTOR_NAME.test(item.executedBy))) {
      throw new Error(`Invalid evidence in ${source}: malformed executedBy at index ${index}`);
    }
    if (seen.has(item.testCaseId)) throw new Error(`Invalid evidence in ${source}: duplicate test case ${item.testCaseId}`);
    seen.add(item.testCaseId);
  }
}

/** Read the same result contract written by saveEvidence. Only absence means unexecuted. */
export function loadEvidence(outputDir: string, category: EvidenceCategory): EvidenceResult[] {
  const filePath = path.join(outputDir, 'evidence', category, `${category}-results.json`);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid evidence in ${filePath}: malformed JSON`);
  }
  requireEvidenceResults(parsed, filePath);
  return parsed;
}

export function enrichResult(
  result: EvidenceResult,
  meta: { regulatoryRef: string; testDescription: string; acceptanceCriteria: string },
): EvidenceResult {
  result.regulatoryRef = meta.regulatoryRef;
  result.testDescription = meta.testDescription;
  result.acceptanceCriteria = meta.acceptanceCriteria;
  return result;
}

/** Evidence stub for a step that needs manual verification. `saveEvidence`
 * counts these via method === 'MANUAL'; a manual step never passes automatically. */
export function manualResult(
  testCaseId: string,
  note: string,
  meta?: { regulatoryRef?: string; testDescription?: string; acceptanceCriteria?: string },
): EvidenceResult {
  return {
    testCaseId,
    timestamp: new Date().toISOString(),
    endpoint: 'N/A',
    method: 'MANUAL',
    responseStatus: 0,
    responseBody: null,
    passed: false,
    notes: `Manual verification required: ${note}`,
    ...meta,
  };
}

/** When the cases ran, from the records' own timestamps, never the time a report was saved or generated. */
export function executionPeriod(records: readonly EvidenceResult[]): string {
  const instants = records.map(record => Date.parse(record.timestamp)).filter(Number.isFinite).sort((a, b) => a - b);
  if (!instants.length) return 'Not executed: no evidence record in this package';
  const [first, last] = [new Date(instants[0]).toISOString(), new Date(instants[instants.length - 1]).toISOString()];
  const unstamped = records.length - instants.length;
  return `${first === last ? first : `${first} to ${last}`} (UTC, from the record timestamps)`
    + (unstamped ? `; ${unstamped} record(s) carry no valid timestamp` : '');
}

/** Checks, redacts and stamps records as saveEvidence saves them: the release under test and the run's marking. */
function stampEvidence(results: EvidenceResult[], category: EvidenceCategory) {
  requireEvidenceResults(results, category);
  results = redactEvidenceSecrets(results) as EvidenceResult[];
  const identity = currentReleaseIdentity();
  if (identity) {
    const stamp = releaseStamp(identity);
    for (const result of results) {
      if (result.releaseUnderTest && result.releaseUnderTest.identityHash !== stamp.identityHash) {
        throw new Error(`Evidence ${result.testCaseId} was produced against release ${result.releaseUnderTest.identityHash}, not ${stamp.identityHash}.`);
      }
    }
    results = results.map(result => ({ ...result, releaseUnderTest: stamp }));
  }
  // A marked run stamps what it is on every record; a record cannot claim
  // otherwise, because whether evidence is synthetic is computed, never chosen.
  const run = currentEvidenceMarking();
  if (run) {
    for (const result of results) {
      if ((result.synthetic && !run.synthetic) || (result.retention && run.retained)) {
        throw new Error(`Evidence ${result.testCaseId} is marked ${result.synthetic ? 'synthetic' : 'not retained'}, which this run is not.`);
      }
      // Who executed a record is the run's --executor, never a record's own claim (IR-090).
      if (result.executedBy !== undefined && result.executedBy !== run.executor) {
        throw new Error(`Evidence ${result.testCaseId} names the executor ${JSON.stringify(result.executedBy)}, but this run `
          + `${run.executor ? `was run by ${JSON.stringify(run.executor)}` : 'names no executor'}.`);
      }
    }
    results = results.map(result => ({
      ...result, ...(run.synthetic ? { synthetic: true as const } : {}), ...(run.retained ? {} : { retention: DEVELOPMENT_RUN_NOTICE }),
      ...(run.executor ? { executedBy: run.executor } : {}),
    }));
  }
  return { results, identity, run };
}

export function saveEvidence(
  outputDir: string,
  category: EvidenceCategory,
  records: EvidenceResult[],
): string {
  const { results, identity, run } = stampEvidence(records, category);
  const evidenceDir = path.join(outputDir, 'evidence', category);
  fs.mkdirSync(evidenceDir, { recursive: true });
  // Written first and exclusively: a category's results are saved once per folder, so a later
  // save never replaces them or leaves an earlier save's cases beside its own (IR-034).
  const filePath = path.join(evidenceDir, `${category}-results.json`);
  try { fs.writeFileSync(filePath, JSON.stringify(results, null, 2), { encoding: 'utf-8', flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`${category.toUpperCase()} evidence is already saved in ${evidenceDir}; evidence is never overwritten.`);
    }
    throw error;
  }
  if (identity) {
    fs.writeFileSync(path.join(evidenceDir, 'release-identity.json'), JSON.stringify(identity, null, 2), 'utf-8');
  }

  for (const result of results) {
    const individualPath = path.join(evidenceDir, `${result.testCaseId}.json`);
    fs.writeFileSync(individualPath, JSON.stringify(result, null, 2), 'utf-8');
  }

  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed).length;
  const manual = results.filter(r => r.method === 'MANUAL').length;
  const summary = {
    category,
    executedAt: new Date().toISOString(),
    executionEnvironment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    releaseUnderTest: identity ?? null,
    total: results.length,
    passed,
    failed,
    manual,
    passRate: results.length > 0 ? `${((passed / results.length) * 100).toFixed(1)}%` : 'N/A',
    results: results.map(r => ({
      testCaseId: r.testCaseId,
      passed: r.passed,
      status: r.responseStatus,
      durationMs: r.durationMs,
      notes: r.notes,
      regulatoryRef: r.regulatoryRef,
      ...(r.outcomeCode ? { outcomeCode: r.outcomeCode } : {}),
    })),
    // Appended last, so an unmarked summary keeps its bytes.
    ...(run?.synthetic ? { synthetic: true, syntheticNotice: SYNTHETIC_NOTICE } : {}),
    ...(run?.declaredPublicData ? { declaredPublicData: true, declaredPublicDataNotice: DECLARED_PUBLIC_DATA_NOTICE } : {}),
    ...(run && !run.retained ? { retention: DEVELOPMENT_RUN_NOTICE } : {}),
    ...(run?.executor ? { executedBy: run.executor } : {}),
  };
  fs.writeFileSync(
    path.join(evidenceDir, `${category}-summary.json`),
    JSON.stringify(summary, null, 2),
    'utf-8',
  );

  const reportLines: string[] = [
    ...evidenceNoticeLines(run),
    `# ${category.toUpperCase()} Test Execution Report`,
    '',
    `| Field | Value |`,
    `|-------|-------|`,
    `| Category | ${category.toUpperCase()} |`,
    // The summary's executedAt is when this report was saved; the cases ran at their own record times (IR-585).
    `| Saved At | ${summary.executedAt} |`,
    `| Cases Executed | ${executionPeriod(results)} |`,
    `| Node.js | ${process.version} |`,
    `| Platform | ${process.platform} ${process.arch} |`,
    // Only when --executor named one, so the report of a run naming none keeps its bytes (IR-090).
    ...(run?.executor ? [`| Executed By | ${run.executor.replace(/\|/g, '\\|')} (attribution only, not a signature) |`] : []),
    `| Total Tests | ${results.length} |`,
    `| Passed | ${passed} |`,
    `| Failed | ${failed} |`,
    `| Manual | ${manual} |`,
    `| Pass Rate | ${summary.passRate} |`,
    // The rows above count every row; the registry cases are counted apart (IR-416).
    `| Registry Cases | ${registryCountsText(registryCounts(results))} |`,
    ...(identity
      ? [
        `| Release Identity | ${identity.identityHash} |`,
        ...RELEASE_COMPONENTS.map(name => {
          const component = releaseComponent(identity, name);
          return `| Release ${name.toUpperCase()} | ${releaseComponentText(component)}${component ? ` (${component.source})` : ''} |`;
        }),
        `| Target Reported Version | ${identity.target?.version ?? (identity.target?.error ? `unavailable: ${identity.target.error}` : 'not reported')} |`,
        `| Framework Commit | ${identity.framework.commit ?? 'unknown'}${identity.framework.dirty ? ' (uncommitted changes)' : ''} |`,
      ]
      : ['| Release Identity | not recorded: no release under test was supplied |']),
    '',
    '---',
    '',
  ];

  for (const r of results) {
    const icon = r.passed ? 'PASS' : r.method === 'MANUAL' ? 'MANUAL' : 'FAIL';
    reportLines.push(`## ${r.testCaseId}: ${icon}`);
    if (r.testDescription) reportLines.push(`**Description:** ${r.testDescription}`);
    if (r.regulatoryRef) reportLines.push(`**Regulatory Reference:** ${r.regulatoryRef}`);
    if (r.acceptanceCriteria) reportLines.push(`**Acceptance Criteria:** ${r.acceptanceCriteria}`);
    reportLines.push(`**Endpoint:** ${r.method} ${r.endpoint}`);
    reportLines.push(`**Status:** HTTP ${r.responseStatus}${r.durationMs ? ` (${r.durationMs}ms)` : ''}`);
    if (r.outcomeCode) reportLines.push(`**Outcome Code:** ${r.outcomeCode}`);
    reportLines.push(`**Result:** ${r.notes}`);
    if (r.requestBody) {
      reportLines.push(`**Request Body:**`);
      reportLines.push('```json');
      reportLines.push(JSON.stringify(r.requestBody, null, 2).slice(0, 500));
      reportLines.push('```');
    }
    if (r.responseBody && r.responseStatus > 0) {
      reportLines.push(`**Response Body (excerpt):**`);
      reportLines.push('```json');
      const bodyStr = JSON.stringify(r.responseBody, null, 2);
      reportLines.push(bodyStr.length > 500 ? bodyStr.slice(0, 500) + '\n... [truncated]' : bodyStr);
      reportLines.push('```');
    }
    reportLines.push('');
    reportLines.push('---');
    reportLines.push('');
  }

  fs.writeFileSync(
    path.join(evidenceDir, `${category}-execution-report.md`),
    reportLines.join('\n'),
    'utf-8',
  );
  // The category is saved whole, so its case journal is spent: an uninterrupted package keeps its file list (IR-166).
  fs.rmSync(caseJournalPath(outputDir, category), { force: true });

  return evidenceDir;
}

// ---------------------------------------------------------------------------
// The case journal: a category's records as each case group completes, so an
// interrupted run keeps its evidence (IR-166)
// ---------------------------------------------------------------------------

/** The outcome code of a registry case an interrupted run never recorded. */
export const RUN_INTERRUPTED = 'RUN_INTERRUPTED';

export function caseJournalPath(outputDir: string, category: EvidenceCategory): string {
  return path.join(outputDir, 'evidence', category, `${category}-journal.jsonl`);
}

/** Appends each record, checked, redacted and stamped as saveEvidence would save it, as one JSON line
 * of evidence/<category>/<category>-journal.jsonl. A journal that cannot be written is a warning, never
 * a stop: the run and its final save go on. */
export function appendCaseJournal(outputDir: string, category: EvidenceCategory, records: EvidenceResult[]): void {
  if (!records.length) return;
  try {
    const { results } = stampEvidence(records, category);
    const file = caseJournalPath(outputDir, category);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const journaledAt = new Date().toISOString();
    fs.appendFileSync(file, results.map(record => `${JSON.stringify({ journaledAt, record })}\n`).join(''), 'utf-8');
  } catch (error) {
    console.error(`  [WARN] ${category.toUpperCase()} case journal not written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Saves an interrupted category through saveEvidence: every journaled record (a case's last line wins),
 * every registry case without one as not executed (CONTRACT, RUN_INTERRUPTED) and a
 * <CATEGORY>-RUN-INTERRUPTED row stating the interruption. Returns undefined when there is no journal. */
export function recoverFromJournal(outputDir: string, category: EvidenceCategory, registryIds: readonly string[],
  reason = 'the run stopped before it saved this category'): EvidenceResult[] | undefined {
  let raw: string;
  try { raw = fs.readFileSync(caseJournalPath(outputDir, category), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const journaled = new Map<string, EvidenceResult>();
  // A line cut short by the interruption is left out and counted.
  let unreadable = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (isRecord(entry) && isRecord(entry.record) && typeof entry.record.testCaseId === 'string') {
        journaled.set(entry.record.testCaseId, entry.record as unknown as EvidenceResult);
      } else unreadable++;
    } catch { unreadable++; }
  }
  const at = new Date().toISOString();
  const label = category.toUpperCase();
  const missing = registryIds.filter(id => !journaled.has(id)).map((testCaseId): EvidenceResult => ({
    testCaseId, timestamp: at, endpoint: 'N/A', method: 'CONTRACT', responseStatus: 0, responseBody: null, passed: false,
    outcomeCode: RUN_INTERRUPTED, notes: `Not executed: the run was interrupted (${reason}) before this case recorded a result.`,
  }));
  const interruption: EvidenceResult = {
    testCaseId: `${label}-RUN-INTERRUPTED`, timestamp: at, endpoint: 'N/A', method: 'CONTRACT', responseStatus: 0,
    responseBody: { reason, journaled: journaled.size, notExecuted: missing.length, unreadableJournalLines: unreadable },
    passed: false, outcomeCode: RUN_INTERRUPTED,
    notes: `The run was interrupted (${reason}) before it saved the ${label} evidence: ${journaled.size} record(s) were recovered from `
      + `the case journal${unreadable ? `, ${unreadable} unreadable journal line(s) were left out` : ''}, and ${missing.length} registry `
      + `case(s) are recorded not executed (${RUN_INTERRUPTED}).`,
  };
  const results = [...journaled.values(), ...missing, interruption]
    .sort((a, b) => a.testCaseId.localeCompare(b.testCaseId, undefined, { numeric: true }));
  saveEvidence(outputDir, category, results);
  return results;
}

/** Recovers every category with a case journal and no results file (generate.ts, after a runner exception
 * or on a signal), each with the registry `registryOf` names for it. A category that cannot be recovered is
 * reported and keeps its journal. Returns the categories saved. */
export function recoverJournaledCategories(outputDir: string, registryOf: (category: EvidenceCategory) => readonly string[],
  reason: string): EvidenceCategory[] {
  const recovered: EvidenceCategory[] = [];
  for (const category of EVIDENCE_CATEGORIES) {
    if (!fs.existsSync(caseJournalPath(outputDir, category))
      || fs.existsSync(path.join(outputDir, 'evidence', category, `${category}-results.json`))) continue;
    try {
      const results = recoverFromJournal(outputDir, category, registryOf(category), reason);
      if (!results) continue;
      recovered.push(category);
      const notExecuted = results.filter(row => row.outcomeCode === RUN_INTERRUPTED && REGISTRY_CASE_ID.test(row.testCaseId)).length;
      console.error(`  [FAIL] ${category.toUpperCase()} evidence recovered from its case journal (${reason}): `
        + `${results.length} records, ${notExecuted} registry case(s) not executed.`);
    } catch (error) {
      console.error(`  [FAIL] ${category.toUpperCase()} case journal not recovered: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return recovered;
}

export async function captureApiCall(opts: CaptureOptions): Promise<EvidenceResult> {
  const fullUrl = opts.url.startsWith('http')
    ? opts.url
    : `${opts.baseUrl.replace(/\/$/, '')}/${opts.url.replace(/^\//, '')}`;

  const timestamp = new Date().toISOString();
  const fetchOpts: RequestInit = {
    method: opts.method,
    ...(opts.redirect ? { redirect: opts.redirect } : {}),
    // fetch sets the multipart boundary itself.
    headers: {
      ...(opts.multipart ? {} : { 'Content-Type': 'application/json' }),
      ...(opts.headers ?? {}),
    },
  };
  const upload = opts.multipart;
  const requestBody = upload
    ? { multipart: { field: upload.field, filename: upload.filename, contentType: upload.contentType, byteLength: upload.bytes.length,
      sha256: createHash('sha256').update(upload.bytes).digest('hex') } }
    : opts.body;

  let responseStatus = 0;
  let responseBody: unknown = null;
  let responseHeaders: Record<string, string> = {};
  let notes = '';
  let passed = false;
  let durationMs = 0;
  let captureError: string | undefined;

  // Timed to the response headers; a failed request records its elapsed time too.
  const startTime = Date.now();
  try {
    fetchOpts.signal = AbortSignal.timeout(opts.timeoutMs ?? 30000);
    if (upload) {
      const form = new FormData();
      form.append(upload.field, new Blob([upload.bytes], { type: upload.contentType }), upload.filename);
      fetchOpts.body = form;
    } else if (opts.body !== undefined && opts.method !== 'GET' && opts.method !== 'HEAD') {
      fetchOpts.body = JSON.stringify(opts.body);
    }
    const response = await qualificationFetch(fullUrl, fetchOpts);
    durationMs = Date.now() - startTime;
    responseStatus = response.status;

    responseHeaders = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    const contentType = response.headers.get('content-type') ?? '';
    if (opts.maxResponseBytes !== undefined) {
      if (!Number.isSafeInteger(opts.maxResponseBytes) || opts.maxResponseBytes <= 0) throw new Error('Invalid response byte limit');
      const reader = response.body?.getReader();
      const chunks: Buffer[] = [];
      let length = 0;
      if (reader) {
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            length += chunk.value.byteLength;
            if (length > opts.maxResponseBytes) {
              await reader.cancel();
              throw new Error('Response exceeds evidence byte limit');
            }
            chunks.push(Buffer.from(chunk.value));
          }
        } finally { reader.releaseLock(); }
      }
      const bytes = Buffer.concat(chunks);
      responseBody = opts.responseFormat === 'binary'
        ? { encoding: 'base64', byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), content: bytes.toString('base64') }
        : contentType.includes('application/json') ? JSON.parse(bytes.toString('utf8')) : bytes.toString('utf8');
    } else if (opts.responseFormat === 'binary') {
      const bytes = Buffer.from(await response.arrayBuffer());
      responseBody = { encoding: 'base64', byteLength: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), content: bytes.toString('base64') };
    } else if (contentType.includes('application/json')) {
      responseBody = await response.json() as unknown;
    } else {
      const text = await response.text();
      responseBody = opts.responseFormat !== 'text' && text.length > 2000 ? text.slice(0, 2000) + '... [truncated]' : text;
    }

    passed = response.ok && !(isRecord(responseBody) && responseBody.success === false);
    notes = passed ? 'Request successful' : `HTTP ${responseStatus} returned`;
  } catch (err: unknown) {
    durationMs = Date.now() - startTime;
    const message = err instanceof Error ? err.message : String(err);
    captureError = message;
    notes = `Request failed: ${message}`;
    responseBody = { error: message };
  }

  return {
    testCaseId: opts.testCaseId,
    timestamp,
    endpoint: fullUrl,
    method: opts.method,
    requestBody,
    requestHeaders: fetchOpts.headers as Record<string, string>,
    responseStatus,
    responseHeaders,
    responseBody,
    passed,
    notes,
    durationMs,
    ...(captureError !== undefined ? { captureError } : {}),
  };
}

export async function captureWithExpectedStatus(
  opts: CaptureOptions,
  expectedStatus: number,
): Promise<EvidenceResult> {
  const result = await captureApiCall(opts);
  if (result.captureError !== undefined || result.responseStatus === 0 || result.responseStatus >= 500) return result;
  result.passed = result.responseStatus === expectedStatus
    && !(expectedStatus < 400 && isRecord(result.responseBody) && result.responseBody.success === false);
  result.notes = result.passed
    ? `Expected ${expectedStatus}, got ${result.responseStatus} — PASS`
    : `Expected ${expectedStatus}, got ${result.responseStatus} — FAIL`;
  return result;
}

export async function captureWithValidator(
  opts: CaptureOptions,
  validator: (status: number, body: unknown) => { passed: boolean; notes: string },
): Promise<EvidenceResult> {
  const result = await captureApiCall(opts);
  if (result.captureError !== undefined || result.responseStatus === 0 || result.responseStatus >= 500) return result;
  if (result.responseStatus >= 200 && result.responseStatus < 300
    && isRecord(result.responseBody) && result.responseBody.success === false) return result;
  try {
    const validation = validator(result.responseStatus, result.responseBody);
    if (typeof validation.passed !== 'boolean' || typeof validation.notes !== 'string') {
      throw new Error('Validator returned an invalid verdict');
    }
    result.passed = validation.passed;
    result.notes = validation.notes;
  } catch (error) {
    result.passed = false;
    result.captureError = error instanceof Error ? error.message : String(error);
    result.notes = `Validation failed: ${result.captureError}`;
  }
  return result;
}
