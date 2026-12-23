import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fork, spawnSync } from 'node:child_process';
import { collectMigrations } from '../collectors/migration-collector';
import { collectRoutes } from '../collectors/route-collector';
import { defaultPlatformRoot, defaultWorkspaceRoot, resolveFrontendRoot, resolveLibreclinicaApiRoot, resolveTrainingModuleRoot } from '../collectors/workspace-paths';
import { buildPlatformSummary } from '../generators/22-platform-validation-summary';
import { SYSTEM_INFO } from '../config/system-info';
import { FLAT_DEVIATION_TABLES, TA3_INSPECTION_COVERAGE } from '../config/ta3-inspection-coverage';
import { capabilityApplicability, notOfferedStatement, readApplicabilityProfile, type ProgramCapabilityId } from '../runners/applicability-profile';
import { checkDeadSettings, checkSoftwareInstallation, checkVendoredReceipts, declaredMajor, run as runIq, SHARED_TYPES_VERIFIER } from '../runners/iq-runner';
import { currentReleaseIdentity, observedComponentTuple, observeTargetVersion, releaseIdentityFromInputs, setReleaseIdentity } from '../runners/release-identity';
import { EDC_SIGNATURE_MEANINGS, RECIPIENT_ROLE_NAMES, ta3LedgerProblems, TA3_LEDGER_REQUIRED } from '../runners/oq-ta3-runner';
import { RECIPIENT_ROLES } from '../runners/ta3-oq-plan';
import { DEVIATION_DETECTION_CONTRACT, DEVIATION_MACHINE_CLASSES, DEVIATION_RECONSTRUCTION_ENTRY, TA3_PQ_CASES } from '../config/ta3-pq-cases';
import { importBenchmarkEvidence } from '../runners/benchmark-evidence';
import { run as runDr } from '../runners/dr-runner';
import { loadRunnerEvidence, mappedCaseState } from '../generators/helpers/evidence-linker';
import { generateAllDocuments, temporaryDirectory } from './generated-documents';

// Checks against sibling checkouts of the estate (npm run test:cross-repo). A
// missing sibling file fails the check and names its path. The only skip is a
// program capability the declared applicability profile does not offer: the skip
// names it not offered, which is never a pass.

const root = path.resolve(__dirname, '..');

/** The offered configuration: VALIDATION_APPLICABILITY_PROFILE names a validation-applicability-profile/1 file
 * (runners/applicability-profile.ts). Without one, every program capability is evaluated as offered (fail closed). */
function offered(t: TestContext, id: ProgramCapabilityId): boolean {
  const file = process.env.VALIDATION_APPLICABILITY_PROFILE;
  const applicability = capabilityApplicability(file ? readApplicabilityProfile(file).profile : undefined, id);
  if (applicability.state === 'required') return true;
  t.skip(`NOT OFFERED: ${notOfferedStatement(applicability)}`);
  return false;
}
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

test('on the real API tree DR-003 reads the backup periods and the legal-hold check, and DR-004 the backup schedule', async t => {
  const rows = await runDr(temporaryDirectory(t, 'accura-dr-cross-'), 'http://127.0.0.1:9', defaultWorkspaceRoot());
  for (const id of ['DR-003', 'DR-004']) {
    const row = rows.find(entry => entry.testCaseId === id);
    assert.ok(row?.passed, `${id}: ${row?.notes ?? 'not recorded'}`);
  }
});

test('every API route the documents name exists in the EDC API with the method they state, and every service, middleware and controller file exists', t => {
  const workspace = defaultWorkspaceRoot();
  const edc = resolveLibreclinicaApiRoot(workspace);
  // app.ts imports or requires each router file, then mounts it under its prefix.
  const app = sibling(path.join(edc, 'src', 'app.ts')).toString('utf8');
  const routerFile = new Map<string, string>();
  for (const [, imported, required, file] of app.matchAll(/(?:import ([^;]+?) from |(?:const|let) ([^=;]+?) = require\()'\.\/routes\/([\w.-]+)'/g)) {
    for (const [name] of (imported ?? required).matchAll(/\w+/g)) routerFile.set(name, `${file}.ts`);
  }
  // A parameter matches a parameter of any name; every other part of a route matches only itself.
  const shape = (route: string) => route.split('/').filter(Boolean).map(part => /^[:{<]/.test(part) ? ':' : part).join('/');
  const collected = collectRoutes(workspace);
  const routes = new Set<string>();
  for (const [, prefix, rest] of app.matchAll(/app\.use\('(\/api\/[^']+)',([^\n]*)/g)) {
    const required = /require\('\.\/routes\/([\w.-]+)'\)/.exec(rest)?.[1];
    const file = required ? `${required}.ts` : [...rest.matchAll(/\w+/g)].map(([name]) => routerFile.get(name)).find(Boolean);
    for (const route of collected.filter(entry => entry.file === file)) routes.add(`${route.method.toUpperCase()} ${shape(`${prefix}/${route.path}`)}`);
  }
  assert.ok(routes.size > 500, `only ${routes.size} routes read from ${edc}`);
  const files = new Set([edc, resolveFrontendRoot(workspace)]
    .flatMap(checkout => fs.readdirSync(path.join(checkout, 'src'), { recursive: true, encoding: 'utf8' })).map(file => path.basename(file)));

  // The protocols make these calls to see them refused, so the EDC must not have them.
  const refused = ['GET api/nonexistent', 'POST api/audit',
    ...['PUT', 'PATCH', 'DELETE'].flatMap(method => [`${method} api/audit/:`, `${method} api/deviation-engine/evaluations/:`])];
  assert.deepEqual(refused.filter(call => routes.has(call)), [], 'the EDC has a route for a call the protocols expect it to refuse');

  const unknown = new Set<string>();
  for (const [document, text] of generateAllDocuments(temporaryDirectory(t, 'accura-document-names-'))) {
    // One or more methods, when the document states them, then the route: "PUT, PATCH and DELETE on /api/...".
    for (const [, stated, named] of text.matchAll(/(?:\b((?:GET|POST|PUT|PATCH|DELETE)(?:(?:, | and | or |\/)(?:GET|POST|PUT|PATCH|DELETE))*) (?:request )?(?:on |to )?)?(?<![\w/])(\/api\/[\w:\-/{}<>*]*)/g)) {
      const route = shape(named.replace(/[/:]+$/, ''));
      const known = (method: string) => routes.has(`${method} ${route}`) || refused.includes(`${method} ${route}`);
      if (stated ? !stated.match(/[A-Z]+/g)!.every(known) : !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].some(known)) unknown.add(`${document}: ${stated ? `${stated} ` : ''}${named}`);
    }
    for (const [file] of text.matchAll(/(?<![\w-])[\w-]+\.(?:service|middleware|controller|guard)\.ts\b/g)) {
      if (!files.has(file)) unknown.add(`${document}: ${file}`);
    }
  }
  assert.deepEqual([...unknown], []);
});

test('served native API image observation flows into IQ-036 and leaves unobserved components unqualified', async t => {
  let cleanDirectory: () => void;
  const cwd = temporaryDirectory({after: cleanup => { cleanDirectory = cleanup; }}, 'accura-native-app-');
  const child = fork(path.join(__dirname, 'fixtures', 'native-health.cjs'), [resolveLibreclinicaApiRoot(defaultWorkspaceRoot())], {
    cwd, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const previous = currentReleaseIdentity();
  t.after(async () => {
    setReleaseIdentity(previous);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    cleanDirectory();
  });
  const port = await new Promise<number>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('Native /health fixture did not start')), 120_000);
    child.once('error', error => { clearTimeout(deadline); reject(error); });
    child.once('exit', code => {
      clearTimeout(deadline);
      reject(new Error('Native /health fixture exited with code ' + code));
    });
    child.once('message', message => {
      clearTimeout(deadline);
      const port = (message as {port?: number}).port;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) reject(new Error('Unexpected native service address'));
      else resolve(port);
    });
  });
  const base = 'http://127.0.0.1:' + port;
  const api = 'sha256:' + 'a'.repeat(64);
  const expected = {api, ui: '1'.repeat(40), core: 'none', training: 'none'};
  const observed = await observeTargetVersion(releaseIdentityFromInputs(expected), base);
  assert.deepEqual(observed.target?.release, {api});
  assert.equal(observedComponentTuple(observed), 'missing');
  setReleaseIdentity(observed);
  const rows = await runIq(temporaryDirectory(t, 'accura-iq036-cross-'), base);
  const result = rows.find(row => row.testCaseId === 'IQ-036');
  assert.ok(result);
  assert.deepEqual([result.passed, result.responseBody, result.outcomeCode], [false, {api}, 'DEPLOYMENT_IDENTITY_UNOBSERVED']);
  await assert.rejects(observeTargetVersion(releaseIdentityFromInputs({...expected, api:'sha256:'+'b'.repeat(64)}), base),
    /target reports api/i);
});

test('on the real trees IQ-034 lists the dead production settings of map/repo-runtime.md 5.4 and IQ-035 verifies every vendored receipt', () => {
  // IQ-034 lists open EDC defects (RT-20); when the EDC fixes one, update this block. The EDC example names
  // STRICT_VALIDATION_RULE_SIGNATURES only in a comment, so IQ-034 must not list it. Every vendored archive has its receipt.
  const workspace = defaultWorkspaceRoot();
  const edc = resolveLibreclinicaApiRoot(workspace);
  sibling(path.join(edc, '.env.production.example'));
  sibling(path.join(resolveFrontendRoot(workspace), 'docker-compose.production.yml'));
  const dead = checkDeadSettings(edc, resolveFrontendRoot(workspace), workspace);
  assert.equal(dead.passed, false, dead.notes);
  const keys = (dead.responseBody as { deadKeys: Array<{ key: string }> }).deadKeys.map(entry => entry.key);
  for (const key of ['BACKUP_ENABLED', 'BACKUP_SCHEDULE', 'BACKUP_RETENTION_DAYS', 'BACKUP_S3_BUCKET']) {
    assert.ok(keys.includes(key), `IQ-034 lists ${key}: ${dead.notes}`);
  }
  assert.ok(!keys.includes('STRICT_VALIDATION_RULE_SIGNATURES'), `IQ-034 lists a setting the EDC example no longer sets: ${dead.notes}`);
  const receipts = checkVendoredReceipts(edc);
  assert.equal(receipts.passed, true, receipts.notes);
  assert.doesNotMatch(receipts.notes, /no receipt/);
});

// The TA3 OQ suites against the EDC checkout (VAL-1/validation-oq, spec P20 4.5). The M-2 block, and the W-1
// TA3 profile block whenever TA3 is offered, fail by name until those items land, so the coordinator sees what is
// missing. The W-1 core EDC profile block holds the native to no partial TA3 claim.

test('the table list of the design specification follows the EDC\'s start-up and holds every non-late table of the TA3 inspection coverage list', () => {
  const declared = new Set(collectMigrations(defaultWorkspaceRoot()).map(entry => entry.table));
  // One table of each form: declared in a module, in an SQL file a module reads, and under a name its caller passes.
  const forms = ['acc_arm_lifecycle_event', 'acc_study_definition_revision', 'acc_edc_return_rationale_start'];
  const missing = [...forms, ...TA3_INSPECTION_COVERAGE.filter(entry => !entry.late).map(entry => entry.table)].filter(table => !declared.has(table));
  assert.deepEqual(missing, [], `EDC start-up declares no table ${missing.join(', ')}`);
});

interface NativeInspectionProbe {
  stores: Array<{ table: string; ta3: boolean; segmentedOnly: boolean }>;
  scoped: Record<string, number[][]>;
}

let nativeInspection: NativeInspectionProbe | undefined;

function inspectionProbe(): NativeInspectionProbe {
  if (nativeInspection) return nativeInspection;
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  const result = spawnSync(process.execPath, [path.join(__dirname, 'fixtures', 'native-inspection-scope.cjs'), edc], {
    cwd: os.tmpdir(), encoding: 'utf8', timeout: 180_000,
  });
  assert.ifError(result.error ?? null);
  assert.equal(result.status, 0, result.stderr.slice(-3000));
  const prefix = 'INSPECTION_PROBE ';
  const report = result.stdout.split(/\r?\n/).find(line => line.startsWith(prefix));
  assert.ok(report, 'the native inspection-store probe returned no report');
  nativeInspection = JSON.parse(report.slice(prefix.length)) as NativeInspectionProbe;
  return nativeInspection;
}

test('native deviation and action evidence predicates isolate sibling studies and return no records for empty scope', () => {
  const { scoped } = inspectionProbe();
  assert.deepEqual(scoped, {
    acc_protocol_deviations: [[1], [2], []],
    acc_deviation_action_events: [[1], [2], []],
    acc_deviation_action_evidence: [[1], [2], []],
  });
});

/** What a TA3 inventory claim must be (P17 2.2.1): the 39 core tables in their fixed order, then only enumerated late
 * tables, each once, with exactly the two segmented-only tables marked. */
function ta3InventoryProblems(declared: NativeInspectionProbe['stores']): string[] {
  const names = declared.map(entry => entry.table);
  const core = TA3_INSPECTION_COVERAGE.filter(entry => !entry.late).map(entry => entry.table);
  const late = TA3_INSPECTION_COVERAGE.filter(entry => entry.late).map(entry => entry.table);
  const problems: string[] = [];
  const missing = core.filter(table => !names.includes(table));
  if (missing.length) problems.push(`required core tables missing (${missing.length}/${core.length}): ${missing.join(', ')}`);
  else if (names.slice(0, core.length).join() !== core.join()) problems.push('P17 2.2.1 declares the core inventory in its fixed order');
  if (new Set(names).size !== names.length) problems.push('every TA3 table must appear once');
  const unexpected = names.slice(core.length).filter(table => !late.includes(table));
  if (unexpected.length) problems.push(`additional tables that are not enumerated late stores: ${unexpected.join(', ')}`);
  const segmented = declared.filter(entry => entry.segmentedOnly).map(entry => entry.table).join();
  if (segmented !== TA3_INSPECTION_COVERAGE.filter(entry => entry.segmentedOnly).map(entry => entry.table).join()) {
    problems.push(`segmented-only tables are ${segmented || 'none'}`);
  }
  return problems;
}

test('W-1 core EDC profile: the native stores keep the flat deviation tables as core stores and claim no partial TA3 inventory', () => {
  // The core EDC supplier scope neither claims nor is judged on the TA3 tables. A TA3 claim the native makes anyway
  // must be the whole ordered inventory, never a partial one.
  const { stores } = inspectionProbe();
  for (const table of FLAT_DEVIATION_TABLES) {
    const store = stores.find(entry => entry.table === table);
    assert.ok(store && !store.ta3 && !store.segmentedOnly, `${table} is a core, flat inspection store`);
  }
  const declared = stores.filter(entry => entry.ta3);
  assert.deepEqual(declared.length ? ta3InventoryProblems(declared) : [], [],
    `the native declares ${declared.length} TA3 stores, which is neither none nor the complete inventory`);
});

test('W-1 TA3 profile: native runtime declares the ordered TA3 inspection inventory and segmented-only tables', t => {
  if (!offered(t, 'ta3-inspection-inventory')) return;
  const { stores } = inspectionProbe();
  const declared = stores.filter(entry => entry.ta3);
  assert.deepEqual(ta3InventoryProblems(declared), [], `W-1: ${declared.length} of ${stores.length} native registrations declare TA3`);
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

// The PQ tied to the O-7 run (VAL-1/validation-pq, spec P20 3.5 and 4.7). O-7 is an optional TA3 capability: an
// offered O-7 fails by name until O-7/cc lands its scorer and reconstruction entry and an actual archived run
// (VALIDATION_O7_ARCHIVED_RUN) reconstructs through them; an excluded one is skipped as not offered.

test('the ten machine classes PQT-003 requires are, in order, the EDC\'s vendored DeviationLogic kinds', () => {
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  const typesFile = path.join(edc, 'src', 'services', 'deviation-engine', 'vendor', 'v2', 'shared-types', 'study-exchange-amendment', 'deviation', 'deviation-types.ts');
  const text = sibling(typesFile).toString('utf8');
  const start = text.indexOf('Machine logic'), end = text.indexOf('export type DeviationLogic');
  assert.ok(start >= 0 && end > start, `${typesFile} has no machine logic block before export type DeviationLogic`);
  const kinds = [...text.slice(start, end).matchAll(/readonly kind: '([a-z_]+)';/g)].map(match => match[1]);
  assert.deepEqual(kinds, [...DEVIATION_MACHINE_CLASSES], `${typesFile}: the machine logic kinds differ from config/ta3-pq-cases.ts`);
});

test('O-7 import with actual CommandCenter and summary-only input withholds reconstruction, performance and manual credit', async t => {
  const cc = path.join(defaultPlatformRoot(), 'CommandCenter');
  sibling(path.join(cc, 'package.json'));
  const dir = temporaryDirectory(t, 'accura-o7-cross-repo-');
  const runDir = path.join(dir, 'summary-only');
  const output = path.join(dir, 'qualification');
  fs.mkdirSync(runDir);
  const metrics = Buffer.from('{"synthetic":true}\n');
  const summary = JSON.parse(sibling(path.join(__dirname, 'fixtures', 'deviation-detection-summary.synthetic.json')).toString('utf8'));
  summary.artifacts = { 'metrics.json': `sha256:${createHash('sha256').update(metrics).digest('hex')}` };
  const summaryBytes = Buffer.from(JSON.stringify(summary));
  fs.writeFileSync(path.join(runDir, 'run-summary.json'), summaryBytes);
  fs.writeFileSync(path.join(runDir, 'metrics.json'), metrics);
  const results = await importBenchmarkEvidence(output, { runDir, commandCenterRoot: cc, pilotImport: false });
  const reconstruction = results.find(row => row.testCaseId === 'BENCHMARK-RECONSTRUCTION');
  assert.ok(reconstruction);
  assert.equal(reconstruction.passed, false);
  assert.equal((reconstruction.responseBody as Record<string, unknown>).reconstructionEntry, DEVIATION_RECONSTRUCTION_ENTRY);
  assert.ok(results.every(row => !row.passed), 'no row receives credit from summary and metrics alone');
  const evidence = loadRunnerEvidence(output);
  const states = TA3_PQ_CASES.map(row => mappedCaseState(row.id, evidence));
  assert.deepEqual(states, ['failed', 'not-executed', 'not-executed', 'not-executed', 'not-executed', 'manual-pending']);
  assert.ok(summaryBytes.equals(fs.readFileSync(path.join(runDir, 'run-summary.json'))));
  assert.ok(metrics.equals(fs.readFileSync(path.join(runDir, 'metrics.json'))));
});

test('O-7: an offered archived deviation reconstruction has its CommandCenter scorer and entry, and an actual archived run reconstructs', async t => {
  if (!offered(t, 'ta3-deviation-reconstruction')) return;
  const cc = path.join(defaultPlatformRoot(), 'CommandCenter');
  sibling(path.join(cc, 'package.json'));
  const entries = ['synthetic-trial/surpass/deviations/score-detection.mjs', DEVIATION_RECONSTRUCTION_ENTRY];
  const missing = entries.filter(file => !fs.statSync(path.join(cc, ...file.split('/')), { throwIfNoEntry: false })?.isFile());
  assert.deepEqual(missing, [], `O-7: the P09 8.3 producer entries missing from ${cc} are ${missing.join(', ')}`);
  // The offered path needs actual archived input through the commissioned reader. This framework's synthetic
  // fixtures and a summary-only input cannot stand in for it.
  const archived = process.env.VALIDATION_O7_ARCHIVED_RUN;
  assert.ok(archived, 'O-7 is offered: name the retained archived deviation detection run (run-summary.json and metrics.json) in VALIDATION_O7_ARCHIVED_RUN');
  const runDir = path.resolve(archived);
  const inFramework = path.relative(root, runDir);
  assert.ok(inFramework.startsWith('..') || path.isAbsolute(inFramework), `O-7: ${runDir} lies in this framework checkout; name the retained archived run`);
  const results = await importBenchmarkEvidence(temporaryDirectory(t, 'accura-o7-archived-'), { runDir, commandCenterRoot: cc, pilotImport: false });
  const row = (id: string) => results.find(entry => entry.testCaseId === id);
  const reconstruction = row('BENCHMARK-RECONSTRUCTION');
  const body = reconstruction?.responseBody as Record<string, unknown> | undefined;
  assert.equal(body?.summaryContract, DEVIATION_DETECTION_CONTRACT, `O-7: ${runDir} is not a deviation detection run`);
  assert.equal(reconstruction?.passed, true, `O-7: ${JSON.stringify(body?.error ?? null)}`);
  assert.equal(row('PQT-001')?.passed, true, row('PQT-001')?.notes);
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
