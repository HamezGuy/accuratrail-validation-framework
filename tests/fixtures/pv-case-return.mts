import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

// The cross-repo suite supplies resolved local checkouts. All records, issuers and deployed credentials are synthetic.
const [edc, csl] = process.argv.slice(2);
assert.ok(edc && csl, 'Expected EDC API and CSL checkout paths.');
const api = createRequire(join(edc, 'package.json'));
const fromCsl = (file) => import(pathToFileURL(join(csl, file)).href);
const { createTrustedContextV1 } = await fromCsl('packages/semantic-core/src/semantic-module/contracts-v1.ts');
const { buildSafetyDiscoveryPolicyV1, discoverConcernsV1, recordDiscoveryV1, safetyReviewHandoffV1 } = await fromCsl(
  'packages/semantic-core/src/semantic-module/safety-linkage-v1.ts',
);
const { edcSafetySourceIdV1, SAFETY_EVIDENCE_PURPOSE } = await fromCsl('adapters/edc/src/semantic-module/safety-case-revision.ts');
const { composeSemanticModuleV1, parseModuleSourceBindingsV1 } = await fromCsl(
  'apps/semantic-api/src/semantic-module/composition.ts',
);
const fixture = api('./tests/fixtures/return-feed/safety-case-revision-v1.json');
let native;
function replace(name, exports) {
  const filename = api.resolve(name),
    entry = new Module(filename);
  Object.assign(entry, { filename, loaded: true, exports });
  api.cache[filename] = entry;
}
const pool = { query: (sql, params) => native.client.query(sql, params), connect: async () => native.client };
replace('./src/config/database.ts', { pool });
replace('./dist/config/database.js', { pool });
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
replace('./src/config/logger.ts', { logger: quietLog });
replace('./dist/config/logger.js', { logger: quietLog });
process.env.ENABLE_M2M_API_KEYS = 'true';
const helpers = api('./tests/helpers/safety-revision-source.ts');
native = await helpers.syntheticSafetyDatabase();
const authority = await helpers.syntheticSafetyAuthority(),
  { key, metadata } = await helpers.syntheticGrantWorkload(native);
const dir = await mkdtemp(join(tmpdir(), 'synthetic-edc-grant-')),
  trustFile = join(dir, 'public.json'),
  issuerFile = join(dir, 'issuer.json');
await writeFile(trustFile, JSON.stringify(authority.config));
await writeFile(
  issuerFile,
  JSON.stringify({
    issuer: fixture.enrollment.issuer,
    kid: 'workload',
    privateJwk: authority.issuerPrivateJwk,
    workloads: [
      {
        apiKeyId: key.apiKeyId,
        serviceUserId: 27,
        organizationId: 37,
        subject: fixture.enrollment.workload,
        enrollmentsBySubject: { 81: [fixture.enrollment.enrollmentId] },
      },
    ],
  }),
);
process.env.EDC_SAFETY_REVISION_AUTHORITY_FILE = trustFile;
process.env.EDC_SAFETY_REVISION_GRANT_ISSUER_FILE = issuerFile;
// Only the ordinary feed identity and the separate sponsor-capacity admission lease are doubled.
// The broker authenticates the real M2M key and rechecks its account, organization, role and sponsor restrictions.
const oidc = './dist/middleware/platform-oidc.middleware.js';
replace(oidc, {
  ...api(oidc),
  directDataExchangeOidcMiddleware: (req, res, next) => {
    if (req.get('authorization') !== 'Bearer synthetic-feed') return res.sendStatus(401);
    req.platformPrincipal = { tenantId: fixture.scope.tenantId, capabilities: [], actorChain: [] };
    next();
  },
  requirePlatformScope: () => (req, res, next) => {
    if (req.get('x-platform-study-id') !== fixture.scope.platformStudyId) return res.sendStatus(403);
    req.platformStudyId = fixture.scope.platformStudyId;
    req.platformNativeStudyId = Number(req.params.studyId);
    next();
  },
});
const capacity = './dist/middleware/sponsor-capacity.middleware.js';
replace(capacity, { ...api(capacity), sponsorCapacityGuard: (_req, _res, next) => next() });
const { sourceReturnEvent } = api('./dist/services/database/edc-return-feed.service.js');
const { SAFETY_FIELDS } = api('./dist/services/ae/safety-domain.js');
const express = api('express'),
  app = express();
app.use(express.json());
app.use('/api/platform/return', api('./dist/routes/edc-return-feed.routes.js').default);
const route = '/api/platform/return/studies/:studyId/safety-case-revisions/:ledgerId';
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const local = 'http://127.0.0.1:' + server.address().port;
// The receiver's requests to the three enrolled origins reach the native routes; the issuer's grants are counted.
const direct = globalThis.fetch;
let grantCount = 0,
  token = '';
globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  assert.ok(['https://issuer.example.test', 'https://native.example.test', 'https://feed.example.test'].includes(target.origin));
  const response = await direct(local + target.pathname + target.search, init);
  if (target.origin === 'https://issuer.example.test' && response.ok) {
    grantCount++;
    token = (await response.clone().json()).grant;
  }
  return response;
};
try {
  const scope = fixture.scope,
    rev = scope.revision,
    fields = fixture.evidence.source.seriousnessCriteria;
  const mapping = {
    crfVersionId: 61,
    yesValue: 'Y',
    noValue: 'N',
    items: Object.fromEntries(SAFETY_FIELDS.map((k, i) => [k, i + 1])),
  };
  const policy = {
    reportable: 'all',
    reportWithinHours: 24,
    acknowledgmentWithinHours: 48,
    definitionHashes: { 61: rev.definitionHash },
    mappings: [mapping],
  };
  await native.pg.query("INSERT INTO acc_safety_policy VALUES(31,72,3,$1,1,jsonb_build_object('verified',true,'signerId',1))", [
    JSON.stringify(policy),
  ]);
  await native.pg.exec('INSERT INTO acc_safety_case(event_crf_id,study_id) VALUES(51,72)');
  async function retain(id, kind, hash, serious, criteria) {
    const code = (b) => (b === null ? '' : b ? 'Y' : 'N');
    const data = {
      studyId: 72,
      studySubjectId: 81,
      crfVersionId: 61,
      eventCrfId: 51,
      sourceHash: hash,
      definitionHash: rev.definitionHash,
      nativeSourceReconciled: true,
      isSerious: serious,
      seriousnessCriteria: criteria,
      values: {
        isSerious: code(serious),
        narrative: 'PRIVATE SYNTHETIC TEXT',
        ...Object.fromEntries(Object.entries(criteria).map(([k, v]) => [k, code(v)])),
      },
    };
    await native.pg.query(
      "INSERT INTO acc_safety_event(event_id,event_crf_id,policy_id,source_hash,source,request_key,request_hash,kind,actor_id,details,created_at) VALUES($1,51,31,$2,$3,$4,'fixture',$5,1,'{}',$6)",
      [id, hash, JSON.stringify(data), randomUUID(), kind, fixture.evidence.recordedAt],
    );
    await native.pg.exec('UPDATE acc_safety_case SET version=version+1 WHERE event_crf_id=51');
  }
  await retain(900, 'source_save', rev.sourceHash, true, fields);
  await native.install();
  await native.pg.query("INSERT INTO acc_platform_study_scope VALUES($1,$2,71,'active')", [
    scope.tenantId,
    scope.platformStudyId,
  ]);
  await native.pg.exec("INSERT INTO acc_edc_return_capture_coverage(entity_table,stream_kind) VALUES('item_data','clinical')");
  const contractResponse = await direct(local + '/api/platform/return/studies/71/clinical/contract', {
    headers: { authorization: 'Bearer synthetic-feed', 'x-platform-study-id': scope.platformStudyId },
  });
  assert.equal(contractResponse.status, 200);
  const viewContract = (await contractResponse.json()).data;
  await retain(901, 'awareness', rev.sourceHash, true, fields);
  const wireScope = { ...scope, streamKind: 'clinical', view: 'minimized-treatment-withheld' };
  async function latestEvent() {
    const rows = (await native.client.query('SELECT * FROM acc_edc_return_capture ORDER BY change_id DESC LIMIT 1')).rows;
    const event = sourceReturnEvent(rows[0], [], wireScope);
    assert.equal(event.entity.type, 'acc_safety_case_revision');
    assert.ok(!JSON.stringify(event).includes('PRIVATE SYNTHETIC TEXT'));
    return event;
  }
  let event = await latestEvent();
  assert.deepEqual(event.entity.context.safetyCaseRevision, rev);
  const tenant = '3b6abdd2-e35d-4d8f-b171-1312de974e14',
    study = 'afaa8b79-0325-49f0-b011-09a1c242f229',
    nativeStudyId = String(scope.nativeStudyId),
    view = 'v4-minimized-blinded';
  const instance = edcSafetySourceIdV1(scope.sourceInstanceId, nativeStudyId),
    now = '2026-12-02T09:00:00.000Z';
  const context = createTrustedContextV1({
    tenantId: tenant,
    studyId: study,
    actor: { subject: 'regional-reader', subjectType: 'service', adapterId: null },
    purpose: 'clinical-data-return',
    purposeOfUse: SAFETY_EVIDENCE_PURPOSE,
    capabilities: ['clinical-data:read'],
    roles: ['clinical-administrator'],
    security: { clearance: 'phi', unblinded: false, viewName: null },
    siteIds: ['72'],
    armIds: null,
    establishedAt: now,
    requestId: null,
  });
  const pin = { digest: viewContract.digest, fromTransactionId: viewContract.fromTransactionId };
  // The deployment enrols the authority; the study's source binding only selects it.
  process.env.SYNTHETIC_PV_FEED = 'synthetic-feed';
  process.env.SYNTHETIC_PV_GRANT = key.rawKey;
  process.env.SEMANTIC_MODULE_EDC_SAFETY_AUTHORITIES_JSON = JSON.stringify([
    {
      id: 'trial',
      tenantId: tenant,
      studyId: study,
      nativeSourceInstanceId: scope.sourceInstanceId,
      edcTenantId: scope.tenantId,
      platformStudyId: scope.platformStudyId,
      nativeStudyId,
      returnFeedBaseUrl: 'https://feed.example.test',
      feedCredentialEnv: 'SYNTHETIC_PV_FEED',
      exactOrigin: 'https://native.example.test',
      grantEndpoint: 'https://issuer.example.test/api/platform/return/safety-case-grants',
      grantCredentialEnv: 'SYNTHETIC_PV_GRANT',
    },
  ]);
  const { policyId, policyRevision, definitionHash, crfVersionId, itemGroupId } = rev;
  const sources = parseModuleSourceBindingsV1(
    JSON.stringify([
      {
        kind: 'edc-safety-case-return',
        tenantId: tenant,
        studyIds: [study],
        sourceInstanceId: instance,
        authorityId: 'trial',
        view,
        purposeOfUse: SAFETY_EVIDENCE_PURPOSE,
        adoption: { policyId, policyRevision, definitionHash, crfVersionId, itemGroupId },
        returnViewContract: pin,
      },
    ]),
  );
  const composed = await composeSemanticModuleV1({
    environment: 'test',
    sources,
    action: null,
    readers: { custodyEvents: async () => event },
  });
  const selected = await composed.registry.selectEffective(context, {
    payloadKind: 'adverse-event-record',
    capability: 'change-read',
    sourceInstanceId: instance,
  });
  assert.equal(selected.status, 'selected');
  const read = (checkpoint = null) => selected.adapter.changes.readChanges(checkpoint, context, 20);
  let page = await read();
  assert.equal(page.status, 'found', JSON.stringify(page));
  const first = page.value.operations[0].record,
    afterOriginal = page.value.nextCheckpoint;
  assert.equal(first.payload.seriousnessCriteriaFlags.hospitalization.state, 'Y');
  assert.equal(first.payload.seriousnessCriteriaFlags.death.state, 'not-recorded');
  assert.equal(first.payload.assessments.length, 0);
  const draft = buildSafetyDiscoveryPolicyV1({
    policyId: 'pv-review',
    version: '1',
    scope: { tenantId: tenant, studyId: study },
    concernKinds: [{ concernKind: 'reported-serious', payloadKinds: ['adverse-event-record'], predicate: 'serious-reported' }],
    reviewState: 'in-review',
    approvalRef: null,
    route: { kind: 'existing-safety-review', queue: 'Regional PV operations' },
  });
  const approved = {
    ...draft,
    reviewState: 'approved',
    approvalRef: { approvalId: 'synthetic-approval', approvedDigest: draft.contentDigest, approvedAt: now, approvalDigest: null },
  };
  const [concern] = discoverConcernsV1(approved, [first]);
  assert.ok(concern);
  const found = recordDiscoveryV1({ concern, discoveredAt: now, existingConcerns: [], policy: approved });
  const queue = safetyReviewHandoffV1(found.concern, approved.route, 'live');
  assert.equal(queue.route.queue, 'Regional PV operations');
  assert.equal(queue.transmission, 'none');
  const replay = await read();
  assert.equal(replay.value.operations[0].record.recordDigest, first.recordDigest);
  assert.equal(
    recordDiscoveryV1({ concern, discoveredAt: now, existingConcerns: [found.concern], policy: approved }).outcome,
    'already-recorded',
  );
  process.env.SYNTHETIC_PV_GRANT = metadata.rawKey;
  assert.equal((await read()).status, 'denied');
  process.env.SYNTHETIC_PV_GRANT = key.rawKey;
  const jwt = token;
  await retain(902, 'source_save', 'c'.repeat(64), false, Object.fromEntries(Object.keys(fields).map((k) => [k, false])));
  event = await latestEvent();
  assert.equal(event.entity.context.safetyCaseRevision.nativeCaseRevision, 3);
  assert.equal(
    (
      await direct(local + route.replace(':studyId', '71').replace(':ledgerId', '902'), {
        headers: { authorization: 'Bearer ' + jwt, 'x-platform-study-id': scope.platformStudyId },
      })
    ).status,
    403,
  );
  page = await read(afterOriginal);
  assert.equal(page.status, 'found', JSON.stringify(page));
  assert.equal(page.value.operations.length, 1);
  const changed = page.value.operations[0].record;
  assert.equal(changed.payload.eventId, first.payload.eventId);
  assert.equal(changed.envelope.source.revision.token, 'rev:3');
  assert.equal(changed.payload.seriousnessCriteriaFlags.hospitalization.state, 'N');
  assert.equal(discoverConcernsV1(approved, [changed]).length, 0);
  delete authority.config.enrollments[fixture.enrollment.enrollmentId];
  await writeFile(trustFile, JSON.stringify(authority.config));
  assert.equal((await read(afterOriginal)).status, 'denied');
  console.log(
    'SYNTHETIC_PV_RESULT ' +
      JSON.stringify({
        grantCount,
        queue: queue.route.queue,
        transmission: queue.transmission,
        original: first.envelope.source.revision.token,
        followup: changed.envelope.source.revision.token,
        retainedClinicalRecord: true,
        deniedAfterRevocation: true,
        feed: 'native',
        grantIssuer: 'native',
      }),
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
  await native.pg.close();
  await unlink(trustFile);
  await unlink(issuerFile);
  await rmdir(dir);
}
