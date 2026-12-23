import * as fs from 'fs';
import * as path from 'path';
import { defaultWorkspaceRoot, resolveLibreclinicaApiRoot } from '../collectors/workspace-paths';
import { login, optionalQualificationCredentials } from './auth';
import {
  type EvidenceResult,
  captureWithValidator,
  isRecord,
  manualResult,
  saveEvidence,
} from './evidence-capture';

async function testBackupEndpoint(baseUrl: string, token: string | null): Promise<EvidenceResult> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  return captureWithValidator(
    {
      testCaseId: 'DR-001',
      method: 'GET',
      url: '/api/backup/status',
      baseUrl,
      headers,
    },
    (status, body) => {
      const ok=Boolean(token) && status===200 && isRecord(body) && body.success===true && isRecord(body.data)
        && isRecord(body.data.statistics) && isRecord(body.data.scheduler) && isRecord(body.data.config);
      return {passed:ok,notes:ok ? 'An authenticated backup status read returned statistics, scheduler and configuration. Inspect jobs and a restored original independently.'
        : 'No authenticated backup status payload observed (HTTP '+status+').'};
    },
  );
}

/** How long the API keeps each backup type, and whether its cleanup reads the active legal holds first.
 * The retention of clinical records is a records procedure: no source file states it. */
function verifyBackupRetention(apiRoot: string): EvidenceResult {
  const backupPath = path.join(apiRoot, 'src', 'services', 'backup', 'backup.service.ts');
  const timestamp = new Date().toISOString();
  const exists = fs.existsSync(backupPath);

  let retentionDays: Record<string, number> | null = null;
  let legalHoldsRead = false;
  if (exists) {
    try {
      const content = fs.readFileSync(backupPath, 'utf-8');
      const days = /retentionDays: \{\s*full: (\d+),\s*incremental: (\d+),\s*transactionLog: (\d+)\s*\}/.exec(content);
      if (days) retentionDays = { full: Number(days[1]), incremental: Number(days[2]), transactionLog: Number(days[3]) };
      const cleanup = /export const cleanupOldBackups\b[\s\S]*?\n\};/.exec(content)?.[0] ?? '';
      legalHoldsRead = cleanup.includes('await activeLegalHoldStudyIds()');
    } catch { /* leave as not read */ }
  }

  return {
    testCaseId: 'DR-003',
    timestamp,
    endpoint: backupPath,
    method: 'FILE_CHECK',
    responseStatus: exists ? 200 : 404,
    responseBody: { fileExists: exists, retentionDays, legalHoldsRead },
    passed: retentionDays !== null && legalHoldsRead,
    notes: !exists
      ? 'backup.service.ts not found'
      : `backup.service.ts ${retentionDays ? `keeps a full backup ${retentionDays.full}, an incremental ${retentionDays.incremental} and a transaction log ${retentionDays.transactionLog} days` : 'states no days per backup type'}; `
        + `its cleanup ${legalHoldsRead ? 'reads the active legal holds' : 'does not read the active legal holds'}`,
  };
}

function verifyBackupScheduler(apiRoot: string): EvidenceResult {
  const schedulerPath = path.join(apiRoot, 'src', 'services', 'backup', 'backup-scheduler.service.ts');
  const timestamp = new Date().toISOString();
  const exists = fs.existsSync(schedulerPath);

  let hasScheduleConfig = false;
  if (exists) {
    try {
      const content = fs.readFileSync(schedulerPath, 'utf-8');
      hasScheduleConfig = /schedul|cron|interval|timer/i.test(content);
    } catch { /* leave as false */ }
  }

  return {
    testCaseId: 'DR-004',
    timestamp,
    endpoint: schedulerPath,
    method: 'FILE_CHECK',
    responseStatus: exists ? 200 : 404,
    responseBody: { fileExists: exists, hasScheduleConfig },
    passed: exists && hasScheduleConfig,
    notes: exists && hasScheduleConfig
      ? 'backup-scheduler.service.ts exists with schedule configuration'
      : exists
        ? 'backup-scheduler.service.ts exists but schedule configuration not detected'
        : 'backup-scheduler.service.ts not found',
  };
}

export async function run(outputDir: string, baseUrl: string, workspaceRoot?: string): Promise<EvidenceResult[]> {
  console.log(`\n  Running DR tests (5 cases) against ${baseUrl}...`);
  const apiRoot = resolveLibreclinicaApiRoot(workspaceRoot || defaultWorkspaceRoot());

  // DR-001 uses this session when one is available; the file checks need none.
  // Without a configured operator there is no session (no built-in account).
  const credentials = optionalQualificationCredentials();
  const token = credentials ? (await login(baseUrl, credentials.username, credentials.password)).session?.token ?? null : null;

  const results: EvidenceResult[] = [];

  let result: EvidenceResult;

  result = await testBackupEndpoint(baseUrl, token);
  result.regulatoryRef = '§11.10(c), §164.308(a)(7)';
  result.testDescription = 'Read backup service status as an authenticated operator';
  result.acceptanceCriteria = 'HTTP 200 success with statistics, scheduler and configuration objects';
  results.push(result);
  console.log(`  DR-001 (Backup Endpoint): ${result.passed ? 'PASS' : 'FAIL'}`);

  result = manualResult('DR-002','Provide the deployed encryption configuration, encrypted backup original and a witnessed decrypt-and-restore readback.');
  result.regulatoryRef = '§164.312(a)(2)(iv)';
  result.testDescription = 'Inspect backup encryption and perform a witnessed decrypt-and-restore';
  result.acceptanceCriteria = 'Retain the deployed configuration, encrypted backup original and witnessed readback';
  results.push(result);
  console.log(`  DR-002 (Encryption Config): MANUAL`);

  result = verifyBackupRetention(apiRoot);
  result.regulatoryRef = '§11.10(c)';
  result.testDescription = 'Inspect backup retention and legal hold in the source checkout';
  result.acceptanceCriteria = 'backup.service.ts states the days each backup type is kept, and its cleanup reads the active legal holds';
  results.push(result);
  console.log(`  DR-003 (Backup Retention): ${result.passed ? 'PASS' : 'FAIL'}`);

  result = verifyBackupScheduler(apiRoot);
  result.regulatoryRef = '§11.10(c)';
  result.testDescription = 'Inspect backup scheduling in the source checkout';
  result.acceptanceCriteria = 'backup-scheduler.service.ts exists with schedule/cron configuration';
  results.push(result);
  console.log(`  DR-004 (Backup Scheduler): ${result.passed ? 'PASS' : 'FAIL'}`);

  result = manualResult('DR-005', 'Full restore verification requires DBA-assisted restore to isolated environment');
  result.regulatoryRef = '§11.10(c), §164.308(a)(7)';
  result.testDescription = 'Full restore from backup verified';
  result.acceptanceCriteria = 'Manual: restored data matches source';
  results.push(result);
  console.log(`  DR-005 (Restore Verify): MANUAL`);

  const passed = results.filter((r) => r.passed).length;
  const manualCount = results.filter((r) => r.method === 'MANUAL').length;
  const failed = results.length - passed - manualCount;
  console.log(`\n  DR Summary: ${passed} passed / ${failed} failed (${manualCount} manual) out of ${results.length} total`);

  const evidencePath = saveEvidence(outputDir, 'dr', results);
  console.log(`  Evidence saved: ${evidencePath}`);
  return results;
}
