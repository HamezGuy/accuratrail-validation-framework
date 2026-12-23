import * as fs from 'fs';
import * as path from 'path';
import { collectMigrations } from '../collectors/migration-collector';
import { collectRoutes } from '../collectors/route-collector';
import { SYSTEM_INFO } from '../config/system-info';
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

/** Returns a warning when the database design or the API routes could not be read; the document states the same. */
export function generate(outputDir: string, workspaceRoot: string): { warnings: string[] } {
  const warnings: string[] = [];
  let c = '';

  c += documentHeader({
    title: 'Design Specification (DS)',
    documentId: `DS-${DOC_YEAR}-001`,
    version: '1.0',
    date: DOC_DATE,
    system: SYSTEM_INFO.fullName,
    classification: 'Confidential - Regulatory',
  });

  c += tableOfContents([
    { level: 1, title: 'System Architecture Overview' },
    { level: 1, title: 'Database Design' },
    { level: 1, title: 'Security Architecture' },
    { level: 1, title: 'API Architecture' },
    { level: 1, title: 'Audit Trail Architecture' },
    { level: 1, title: 'Electronic Signature Architecture' },
    { level: 1, title: 'Backup and Recovery Architecture' },
    { level: 1, title: 'Deployment Architecture' },
    { level: 1, title: 'Approval Signatures' },
  ]) + '\n';
  c += hr();

  // System Architecture
  c += section(2, 'System Architecture Overview');
  c += `The **${SYSTEM_INFO.fullName}** is composed of the components below. The Intelligence Layer that ` +
    'builds studies from protocols is a separate system outside this release.\n\n';
  c += markdownTable(
    ['Component', 'Technology', 'Version', 'Purpose'],
    [
      ['Frontend', `Angular ${SYSTEM_INFO.architecture.frontend.version} SPA`, SYSTEM_INFO.architecture.frontend.version, 'Clinical UI - eCRF entry, review, signatures, dashboards'],
      ['Backend API', 'Express/Node.js', 'Node 20+', 'REST API - auth, authorization, business logic, audit trails'],
      ['Database', SYSTEM_INFO.architecture.database.name, SYSTEM_INFO.architecture.database.version, 'Persistent storage of all regulated electronic records'],
      ['Shared Types', '@accura-trial/shared-types', 'TS 5.x', 'Canonical DTOs for type-safe API contracts'],
      ['Interop Middleware', 'InversifyJS + Axios', '6.x', 'EHR/FHIR integration via hexagonal architecture'],
      ['AI Pipeline', SYSTEM_INFO.architecture.aiPipeline.name, SYSTEM_INFO.architecture.aiPipeline.version, 'Protocol parsing (human-reviewed, not auto-applied)'],
    ],
  );
  c += '\nThe November 2026 Ohio deployment records place the Angular assets on S3 behind CloudFront. The browser connects through the application load balancer to the native EDC API and its PostgreSQL database. Qualify the actual release routes.\n\n';
  c += hr();

  // Database Design
  c += section(2, 'Database Design');
  try {
    const tables = collectMigrations(workspaceRoot);
    c += `Start-up of the selected API checkout declares the ${tables.length} tables below: in src/config/migrations.ts, the modules it imports and the SQL files they read. ` +
      'Tables that come only with LibreClinica\'s own schema are not among them. Qualify the installed schema using the applied migration ledger and a database readback.\n\n';
    c += markdownTable(['Table', 'Declared in'], tables.map(entry => [entry.table, entry.sourceFile]));
  } catch (error) {
    const notRead = `Database design not read: ${error instanceof Error ? error.message : String(error)}`;
    warnings.push(notRead);
    c += `**${notRead}**\n`;
  }
  c += '\nAuto-camelization: `config/database.ts` converts snake_case columns to camelCase JS properties automatically.\n\n';
  c += hr();

  // Security Architecture
  c += section(2, 'Security Architecture');
  c += '**JWT Authentication:** Login verifies bcrypt hash -> issues JWT with userId, role, permissions, exp -> auth.middleware.ts verifies on every request, checks token blocklist.\n\n';
  c += '**RBAC:** 6 roles (Admin, Data Manager, Investigator, Coordinator, Monitor, Viewer) with 42 granular permissions enforced at route and data levels.\n\n';
  c += markdownTable(
    ['Control', 'Implementation', 'Regulatory Ref'],
    [
      ['Password hashing', 'bcrypt (salt rounds 10)', '11.300'],
      ['Password expiration', 'Checked on login; off unless PASSWORD_EXPIRY_DAYS is set', '11.300(b)'],
      ['Password history', 'Last 5 passwords checked via acc_password_history', '11.300(b)'],
      ['Account lockout', 'Lock after 5 failed attempts, admin notification', '11.300(d)'],
      ['Token blocklist', 'Revoked tokens checked on every request', '11.10(d)'],
      ['Session revocation', 'All of an account\'s sessions are revoked by POST /api/users/:id/revoke-sessions, a password change, or an administrator role change, disable, lock, deletion or study removal; every session of a locked or inactive account is refused while that state lasts', '11.300(c)'],
      ['Idle timeout', 'Server-side idle timeout per session (sid), default 30 minutes, plus frontend idle detection that forces re-auth', '164.312(a)(2)(iii)'],
      ['Multiple sessions (devices)', 'Simultaneous independent sessions per account; each session (JWT sid) is tracked and verified independently (exact-session logout, refresh and audit); a new login does not end other sessions', '11.10(d)'],
      ['Device fingerprint', 'Optional x-device-fingerprint recorded at login when an API client supplies it; a mismatch raises an alert only, which is not enforced device binding (fingerprint-mismatch rejection, URS-010, is unresolved)', '11.10(h)'],
      ['TLS enforcement', 'HTTPS with HSTS preload', '164.312(e)(1)'],
      ['Security headers', 'CSP, X-Frame-Options, X-Content-Type-Options', '164.312(c)(1)'],
    ],
  );
  c += '\n';
  c += hr();

  // API Architecture
  c += section(2, 'API Architecture');
  c += 'Request lifecycle: Route -> Rate Limiter -> Auth -> Authorization -> Validation -> Audit -> Part 11 -> Controller -> Service -> Response\n\n';
  c += markdownTable(
    ['Middleware', 'File', 'Purpose'],
    [
      ['Rate Limiter', 'rateLimiter.middleware.ts', 'DDoS protection via request rate limiting'],
      ['Authentication', 'auth.middleware.ts', 'JWT verification, token blocklist, user attachment'],
      ['Authorization', 'authorization.middleware.ts', 'Role and permission verification (RBAC)'],
      ['Validation', 'validation.middleware.ts', 'Joi schema validation of request body/params/query'],
      ['Audit', 'audit.middleware.ts', '21 CFR Part 11 audit trail; fails mutation if audit DB down'],
      ['Part 11', 'part11.middleware.ts', 'E-signature two-component verification, data lock enforcement'],
      ['Reason for Change', 'audit.middleware.ts (requireReasonForChange)', 'Blocks clinical data edits without reason'],
      ['Error Handler', 'errorHandler.middleware.ts', 'Global error handler; strips PHI from responses'],
    ],
  );
  const routes = collectRoutes(workspaceRoot);
  if (routes.length) {
    c += `\nThe route files of the selected API checkout declare ${routes.length} routes that can be read here, in ${new Set(routes.map(route => route.file)).size} files. Verify enabled handlers and task routing on the release target.\n\n`;
  } else {
    const notRead = 'API routes not read: the selected API checkout has no route file with a route';
    warnings.push(notRead);
    c += `\n**${notRead}**\n\n`;
  }
  c += hr();

  // Audit Trail
  c += section(2, 'Audit Trail Architecture');
  c += 'Dual mechanism: (1) audit.middleware.ts logs every API mutation, (2) audit_log_event records field-level clinical data changes.\n\n';
  c += 'SHA-256 hash chain: Each entry hash = SHA-256(content + previous_hash). Tamper detection by chain verification.\n\n';
  c += 'Immutability: INSERT-only tables, database triggers prevent UPDATE/DELETE, reason-for-change required on clinical edits.\n\n';
  c += 'PHI protection: sanitizeRequestBody() redacts patient names, DOB, SSN, diagnoses from logs.\n\n';
  c += hr();

  // E-Signatures
  c += section(2, 'Electronic Signature Architecture');
  c += 'Signing flow: User action -> re-auth prompt -> server verifies username + password (two components per 11.200) -> SHA-256 hash of record -> signature stored with signer_name, signed_at, meaning -> audit entry.\n\n';
  c += 'Record linking: SHA-256 record_hash in acc_esignatures prevents excision/copying (11.70).\n\n';
  c += 'Auto-invalidation: Record modification sets is_valid=false on existing signatures.\n\n';
  c += 'Manifestation: Exports include printed name, date/time, meaning per 11.50.\n\n';
  c += hr();

  // Backup
  c += section(2, 'Backup and Recovery Architecture');
  c += markdownTable(
    ['Component', 'Implementation', 'Details'],
    [
      ['Encryption', 'AES-256-GCM', 'A key of its own for each backup, derived from ENCRYPTION_MASTER_KEY'],
      ['Scheduling', 'backup-scheduler.service.ts', 'Weekly full, daily incremental and hourly transaction log backups while BACKUP_SCHEDULER_ENABLED is true'],
      ['Retention', 'backup.service.ts', 'Days set per backup type; no expired backup is deleted while a study is under an active legal hold'],
      ['Cloud Storage', 'cloud-storage.service.ts', 'Offsite storage for disaster recovery'],
    ],
  );
  c += '\n';
  c += hr();

  // Deployment
  c += section(2, 'Deployment Architecture');
  c += markdownTable(
    ['Component', 'Platform', 'Details'],
    [
      ['Backend API', 'AWS ECS Fargate (us-east-2)', 'Docker image from ECR, service accuratrials-api-v2 behind an application load balancer'],
      ['Standalone Java service', 'Historical Ohio deployment', 'Public routing detached on November 27, 2026. Verify the selected release topology.'],
      ['Training service', 'Release-specific', 'Verify active task, route through the native API and effective duty policy.'],
      ['Frontend', 'S3 and CloudFront in the November 2026 Ohio release record', `Angular ${SYSTEM_INFO.architecture.frontend.version} SPA`],
      ['Database', 'AWS RDS PostgreSQL 14', 'Instance accuratrials-hipaa-db'],
      ['Build and deployment', 'Release-specific', 'Inspect completed CI, deployed digests and the authorized change record.'],
    ],
  );
  c += '\n';
  c += markdownTable(
    ['Environment', 'API', 'Frontend'],
    [
      ['Production', SYSTEM_INFO.environments.production.apiUrl, SYSTEM_INFO.environments.production.frontendUrl],
      ['Staging', SYSTEM_INFO.environments.staging.apiUrl, SYSTEM_INFO.environments.staging.frontendUrl],
      ['Development', SYSTEM_INFO.environments.development.apiUrl, SYSTEM_INFO.environments.development.frontendUrl],
    ],
  );
  c += '\n';
  c += hr();

  c += approvalBlock(['System Architect', 'QA Lead', 'Project Manager', 'Regulatory Affairs']);
  c += '\n---\n*End of Document*\n';

  fs.writeFileSync(path.join(outputDir, '21-design-specification.md'), c);
  return { warnings };
}
