import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { defaultPlatformRoot, defaultWorkspaceRoot, resolveFrontendRoot, resolveLibreclinicaApiRoot, resolveTrainingModuleRoot } from '../collectors/workspace-paths';
import { buildPlatformSummary } from '../generators/22-platform-validation-summary';
import { SYSTEM_INFO } from '../config/system-info';
import { TA3_INSPECTION_COVERAGE } from '../config/ta3-inspection-coverage';
import { checkDeadSettings, checkSoftwareInstallation, checkVendoredReceipts, declaredMajor, SHARED_TYPES_VERIFIER } from '../runners/iq-runner';
import { EDC_SIGNATURE_MEANINGS, RECIPIENT_ROLE_NAMES, ta3LedgerProblems, TA3_LEDGER_REQUIRED } from '../runners/oq-ta3-runner';
import { RECIPIENT_ROLES } from '../runners/ta3-oq-plan';
import { DEVIATION_MACHINE_CLASSES, DEVIATION_RECONSTRUCTION_ENTRY } from '../config/ta3-pq-cases';

// Checks against sibling checkouts of the estate (npm run test:cross-repo). A
// missing sibling file fails the check and names its path; nothing is skipped.

const root = path.resolve(__dirname, '..');
const PACKAGE = '@accura-trial/shared-types';

function sibling(file: string): Buffer {
  assert.ok(fs.existsSync(file), `the cross-repo check needs ${file}, which is missing`);
  return fs.readFileSync(file);
}

test('the framework vendors the EDC API\'s shared-types build: the same selector, lock integrity, archive and receipt bytes', () => {
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  const edcSelector = JSON.parse(sibling(path.join(edc, 'package.json')).toString('utf8')).dependencies?.[PACKAGE];
  const selector = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies[PACKAGE];
  assert.equal(selector, edcSelector, `the EDC API at ${edc} pins ${edcSelector}`);
  const lockEntry = (lockfile: Buffer) => {
    const { version, resolved, integrity } = JSON.parse(lockfile.toString('utf8')).packages[`node_modules/${PACKAGE}`] ?? {};
    return { version, resolved, integrity };
  };
  assert.deepEqual(
    lockEntry(fs.readFileSync(path.join(root, 'package-lock.json'))),
    lockEntry(sibling(path.join(edc, 'package-lock.json'))),
  );
  const relative = selector.replace(/^file:/, '');
  for (const file of [relative, `${relative}.json`]) {
    assert.ok(sibling(path.join(edc, file)).equals(fs.readFileSync(path.join(root, file))), `${file} differs from the EDC API's copy`);
  }
});

test('installed training, API, UI and framework packages agree on the public quiz wire', () => {
  const workspace = defaultWorkspaceRoot();
  const training = resolveTrainingModuleRoot(workspace);
  assert.ok(training, 'the training service checkout is required for quiz contract verification');
  const contract = `${PACKAGE}/training-assessment`;
  const cases = require(`${contract}/vectors`) as Record<string, {
    valid: Array<{name: string; value: unknown}>;
    invalid: Array<{name: string; value: unknown}>;
  }>;
  const validators = {
    startRequest: 'isStartTrainingRequest', submitRequest: 'isSubmitQuizRequest',
    startedRecord: 'isStartedTrainingRecord', recordedResult: 'isRecordedTrainingQuizResult',
    failure: 'isTrainingAssessmentFailure',
  };
  for (const checkout of [training, resolveLibreclinicaApiRoot(workspace), resolveFrontendRoot(workspace), root]) {
    const installed = createRequire(path.join(checkout, 'package.json'));
    const entry = fs.realpathSync(installed.resolve(contract));
    const directory = fs.realpathSync(path.join(checkout, 'node_modules', PACKAGE));
    assert.ok(entry.startsWith(directory + path.sep), `${checkout} must load its installed package`);
    const api = installed(contract) as Record<string, (value: unknown) => boolean>;
    for (const [operation, validator] of Object.entries(validators)) {
      const vectors = cases[operation];
      assert.ok(vectors?.valid.length && vectors.invalid.length, `missing vectors for ${operation}`);
      for (const [kind, expected] of [['valid', true], ['invalid', false]] as const) {
        for (const vector of vectors[kind]) {
          assert.equal(api[validator](vector.value), expected, `${checkout}: ${operation} ${vector.name}`);
        }
      }
    }
  }
});

test('on the real trees IQ-005, IQ-006 and IQ-008 pass for the API, the UI and the framework, with the EDC verifier', () => {
  const workspace = defaultWorkspaceRoot();
  const edc = resolveLibreclinicaApiRoot(workspace);
  const ui = resolveFrontendRoot(workspace);
  const verifierFile = path.join(edc, SHARED_TYPES_VERIFIER);
  sibling(verifierFile);
  assert.equal(typeof require(verifierFile).verifyPinnedStudyContract, 'function', `${verifierFile} exports verifyPinnedStudyContract`);
  const angular = JSON.parse(sibling(path.join(ui, 'package.json')).toString('utf8')).dependencies?.['@angular/core'];
  assert.equal(String(declaredMajor(angular ?? '')), SYSTEM_INFO.architecture.frontend.version,
    `config/system-info.ts states the Angular major ${ui}/package.json declares (${angular})`);
  const results = checkSoftwareInstallation(workspace, edc);
  for (const id of ['IQ-005', 'IQ-006', 'IQ-008']) {
    const result = results.find(entry => entry.testCaseId === id);
    assert.ok(result?.passed, `${id}: ${result?.notes ?? 'not recorded'}`);
  }
  const consumers = (results.find(entry => entry.testCaseId === 'IQ-008')!.responseBody as { consumers: Array<{ name: string; root: string; verified: boolean }> }).consumers;
  assert.deepEqual(consumers.map(entry => [entry.name, entry.root, entry.verified]),
    [['api', edc, true], ['ui', ui, true], ['validation-framework', root, true]]);
});

test('on the real trees IQ-034 lists the dead production settings of map/repo-runtime.md 5.4 and IQ-035 names the interop archive', () => {
  // These are open defects of the EDC (RT-20, F17-09); when the EDC fixes one, update this block.
  const workspace = defaultWorkspaceRoot();
  const edc = resolveLibreclinicaApiRoot(workspace);
  sibling(path.join(edc, '.env.production.example'));
  sibling(path.join(resolveFrontendRoot(workspace), 'docker-compose.production.yml'));
  const dead = checkDeadSettings(edc, resolveFrontendRoot(workspace), workspace);
  assert.equal(dead.passed, false, dead.notes);
  const keys = (dead.responseBody as { deadKeys: Array<{ key: string }> }).deadKeys.map(entry => entry.key);
  for (const key of ['STRICT_VALIDATION_RULE_SIGNATURES', 'BACKUP_ENABLED', 'BACKUP_SCHEDULE', 'BACKUP_RETENTION_DAYS', 'BACKUP_S3_BUCKET']) {
    assert.ok(keys.includes(key), `IQ-034 lists ${key}: ${dead.notes}`);
  }
  const receipts = checkVendoredReceipts(edc);
  assert.equal(receipts.passed, false, receipts.notes);
  assert.match(receipts.notes, /@accura-trial\/interop-middleware: no receipt .*accura-trial-interop-middleware-0\.3\.0\.[0-9a-f]{16}\.tgz\.json/);
});

// The TA3 OQ suites against the EDC checkout (VAL-1/validation-oq, spec P20 4.5). The W-1 and M-2
// blocks fail by name until those items land, so the coordinator sees what is missing.

/** The tables the EDC's src creates (CREATE TABLE, with or without IF NOT EXISTS), read with git grep over tracked files. */
function edcCreatedTables(edc: string): Set<string> {
  const found = spawnSync('git', ['-C', edc, 'grep', '-h', '-o', '-i', '-E', 'CREATE TABLE (IF NOT EXISTS )?"?[a-z_.]*acc_[a-z0-9_]+', '--', 'src'], { encoding: 'utf8' });
  assert.equal(found.error, undefined, `git grep could not read ${edc}`);
  assert.ok(found.status === 0 || found.status === 1, `git grep failed in ${edc}: ${found.stderr}`);
  return new Set([...found.stdout.matchAll(/(acc_[a-z0-9_]+)/g)].map(match => match[1]));
}

test('every non-late table of the TA3 inspection coverage list is created by the EDC at the sibling head', () => {
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  sibling(path.join(edc, 'package.json'));
  const created = edcCreatedTables(edc);
  const missing = TA3_INSPECTION_COVERAGE.filter(entry => !entry.late && !created.has(entry.table)).map(entry => entry.table);
  assert.deepEqual(missing, [], `no CREATE TABLE in ${edc}/src for ${missing.join(', ')}`);
});

test('W-1: the coverage list is, in order, the EDC\'s INSPECTION_STORES tables declared ta3: true', () => {
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  const exportService = path.join(edc, 'src', 'services', 'database', 'fda-inspection-export.service.ts');
  const text = sibling(exportService).toString('utf8');
  assert.match(text, /\bta3\s*:\s*true\b/, `W-1 not landed: ${exportService} declares no INSPECTION_STORES table with ta3: true (spec P17 2.2.1)`);
  // Declarations of the form {table:'<name>', ..., ta3: true} (P17 2.2.2); a new form must update this reader.
  const declared = [...text.matchAll(/table\s*:\s*'([a-z0-9_]+)'[^{}]*?\bta3\s*:\s*true/g)].map(match => match[1]);
  const core = TA3_INSPECTION_COVERAGE.filter(entry => !entry.late).map(entry => entry.table);
  assert.deepEqual(declared.slice(0, core.length), core, `${exportService}: the first ${core.length} ta3 declarations differ from config/ta3-inspection-coverage.ts`);
  const late = TA3_INSPECTION_COVERAGE.filter(entry => entry.late).map(entry => entry.table);
  assert.deepEqual(declared.slice(core.length).filter(table => !late.includes(table)), [], 'every late table the EDC declares is in the coverage list');
  const segmented = [...text.matchAll(/table\s*:\s*'([a-z0-9_]+)'[^{}]*?\bsegmentedOnly\s*:\s*true/g)].map(match => match[1]);
  assert.deepEqual(segmented, TA3_INSPECTION_COVERAGE.filter(entry => entry.segmentedOnly).map(entry => entry.table));
});

test('M-2: edc-ta3-ledger/1 requires the members OQ-237 checks, and the EDC\'s synthetic ledger passes those checks', () => {
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  const schemaFile = path.join(edc, 'src', 'services', 'data-factory', 'contracts', 'edc-ta3-ledger-v1.schema.json');
  const fixtureFile = path.join(edc, 'tests', 'fixtures', 'ta3-ledger', 'edc-ta3-ledger-v1.synthetic.json');
  assert.ok(fs.existsSync(schemaFile), `M-2 not landed: ${schemaFile} is missing`);
  const schema = JSON.parse(fs.readFileSync(schemaFile, 'utf8'));
  assert.deepEqual([...schema.required].sort(), [...TA3_LEDGER_REQUIRED].sort(), `${schemaFile} requires other top-level members than runners/oq-ta3-runner.ts checks`);
  assert.ok(fs.existsSync(fixtureFile), `M-2 not landed: ${fixtureFile} is missing`);
  const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
  assert.deepEqual(ta3LedgerProblems(fixture, { required: schema.required, blinded: fixture.armGrouping === 'withheld' }), [], fixtureFile);
});

test('the system version is the label the EDC API reports at /health (IR-041)', () => {
  const versionFile = path.join(resolveLibreclinicaApiRoot(defaultWorkspaceRoot()), 'src', 'config', 'version.ts');
  const match = /export const APP_VERSION = '([^']+)'/.exec(sibling(versionFile).toString('utf8'));
  assert.ok(match, `${versionFile} defines APP_VERSION`);
  assert.equal(SYSTEM_INFO.version, match[1]);
});

test('the signature meanings the TA3 cases expect are the EDC\'s own', () => {
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  const middleware = path.join(edc, 'src', 'middleware', 'part11.middleware.ts');
  const text = sibling(middleware).toString('utf8');
  for (const [name, meaning] of Object.entries(EDC_SIGNATURE_MEANINGS)) {
    const match = new RegExp(`export const ${name} = '([^']+)'`).exec(text);
    assert.ok(match, `${middleware} defines ${name}`);
    assert.equal(match[1], meaning, name);
  }
});

test('the escalation recipient role names are the ones O-2 resolves holders by, through the EDC\'s auth-core', () => {
  // O-2 (deviation-escalation.service.ts lockRecipients) keeps a study role row whose getRoleByName(role_name).name is the
  // recipient role; the OQ recipient and policy decider checks match staff list roles against RECIPIENT_ROLE_NAMES.
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  const policyFile = path.join(edc, 'src', 'services', 'deviation-engine', 'deviation-escalation-policy.ts');
  const declared = /export const DEVIATION_ESCALATION_RECIPIENT_ROLES = \[([^\]]*)\]/.exec(sibling(policyFile).toString('utf8'));
  assert.ok(declared, `${policyFile} declares DEVIATION_ESCALATION_RECIPIENT_ROLES`);
  const roles = [...declared[1].matchAll(/'([a-z_]+)'/g)].map(match => match[1]);
  assert.deepEqual(roles, [...RECIPIENT_ROLES], `${policyFile}: the recipient roles differ from runners/ta3-oq-plan.ts`);
  assert.deepEqual(Object.keys(RECIPIENT_ROLE_NAMES), roles, 'RECIPIENT_ROLE_NAMES names every recipient role, in order');
  const authCore = path.join(edc, 'node_modules', '@accura-trial', 'auth-core');
  sibling(path.join(authCore, 'package.json'));
  const { getRoleByName, expandRoleAliases } = require(authCore) as { getRoleByName(name: string): { name: string }; expandRoleAliases(role: string): string[] };
  for (const role of roles) {
    assert.deepEqual([...RECIPIENT_ROLE_NAMES[role]].sort(), [...expandRoleAliases(role)].sort(), `${role}: the EDC's auth-core role names`);
    for (const name of RECIPIENT_ROLE_NAMES[role]) assert.equal(getRoleByName(name).name, role, `getRoleByName('${name}')`);
  }
});

// The PQ tied to the O-7 run (VAL-1/validation-pq, spec P20 3.5 and 4.7). The O-7 block fails by name until
// O-7/cc lands its scorer and reconstruction entry; then the real-bytes import fixture of spec 4.7 is due.

test('the ten machine classes PQT-003 requires are, in order, the EDC\'s vendored DeviationLogic kinds', () => {
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  const typesFile = path.join(edc, 'src', 'services', 'deviation-engine', 'vendor', 'v2', 'shared-types', 'study-exchange-amendment', 'deviation', 'deviation-types.ts');
  const text = sibling(typesFile).toString('utf8');
  const start = text.indexOf('Machine logic'), end = text.indexOf('export type DeviationLogic');
  assert.ok(start >= 0 && end > start, `${typesFile} has no machine logic block before export type DeviationLogic`);
  const kinds = [...text.slice(start, end).matchAll(/readonly kind: '([a-z_]+)';/g)].map(match => match[1]);
  assert.deepEqual(kinds, [...DEVIATION_MACHINE_CLASSES], `${typesFile}: the machine logic kinds differ from config/ta3-pq-cases.ts`);
});

test('O-7: the CommandCenter checkout holds the deviation detection scorer and its reconstruction entry', () => {
  const cc = path.join(defaultPlatformRoot(), 'CommandCenter');
  sibling(path.join(cc, 'package.json'));
  for (const file of [DEVIATION_RECONSTRUCTION_ENTRY, 'synthetic-trial/surpass/deviations/score-detection.mjs']) {
    const full = path.join(cc, ...file.split('/'));
    assert.ok(fs.existsSync(full), `O-7 not landed: ${full} is missing (spec P09 8.3); a deviation detection import fails BENCHMARK-RECONSTRUCTION until it exists`);
  }
});

// The platform inventory against the sibling heads (VAL-1/validation-platform, spec P20 4.4). A statement that
// moved or a probe that stopped matching fails here and forces an update of config/platform-inventory.ts.

test('every platform repository resolves, and every statement literal and probe of the inventory is found at the sibling heads', () => {
  const summary = buildPlatformSummary(defaultWorkspaceRoot());
  assert.equal(summary.systems.length, 14, 'the summary lists the fourteen systems of the inventory');
  assert.equal(summary.platformRoot, defaultPlatformRoot());
  for (const system of summary.systems) {
    assert.ok(system.repo, `${system.id}: no repository found under ${summary.platformRoot}`);
    assert.match(system.head ?? '', /^[0-9a-f]{40}$/, `${system.id}: ${system.repo} is not its own git checkout`);
    if ('status' in system.statement) {
      assert.equal(system.statement.status, 'not-stated', `${system.id}: ${'detail' in system.statement ? system.statement.detail : ''}`);
    }
    for (const gap of system.gaps) {
      if (!gap.probe) continue;
      assert.equal(gap.probe.status, 'open', `${system.id} ${gap.id}: ${gap.probe.rule} ${JSON.stringify(gap.probe.literal)} in ${gap.probe.file} `
        + `is ${gap.probe.status}; update config/platform-inventory.ts`);
    }
  }
  const [change] = summary.pendingValidatedChanges;
  assert.ok('file' in change.category.sop, `the SOP-CC-001 category row: ${JSON.stringify(change.category.sop)}`);
  assert.deepEqual(change.flags.map(flag => [flag.flag, flag.value]),
    [['ENABLE_DEVIATION_ENGINE', false], ['ENABLE_DOMAIN_EVENTS', false], ['ENABLE_DEVIATION_DECISIONS', false]],
    'the EDC production profile keeps the D-04 settings off');
});
