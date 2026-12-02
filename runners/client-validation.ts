import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { caseState, EXPECTED_CASES } from '../generators/helpers/qualification-state';
import { TA3_OQ_CASES } from '../config/ta3-oq-cases';
import { TA3_PQ_CASES } from '../config/ta3-pq-cases';
import { PILOT_PQ_CASES } from '../config/pilot-cases';
import { PART11_MAPPINGS } from '../generators/helpers/compliance-mapping';
import { VALIDATION_PACKAGE_REQUIREMENT } from '../generators/helpers/tmf-filing';
import { canonicalJson, isRecord, requireEvidenceResults, strictObject } from './evidence-capture';
import { parseQualificationPlanReference, verifyPackage, type PackageVerification, type PackageManifest } from './evidence-package';
import { SHA256_HEX, observedComponentTuple, releaseStamp } from './release-identity';
import { capabilityApplicability, capabilityExclusionRequirement, isProgramScope, notOfferedStatement, parseApplicabilityProfile, PROGRAM_CAPABILITIES,
  PROGRAM_SCOPE_LABELS, scopeIncludes, scopePrograms, type ApplicabilityProfile, type ProgramScope } from './applicability-profile';

/** The integrity verifier and original bytes must address the same retained master. */
export interface MasterReader {
  verify(directory: string): PackageVerification;
  read(directory: string, name: string): Buffer;
}
export const retainedMaster: MasterReader = { verify: verifyPackage, read: (dir, name) => fs.readFileSync(path.join(dir, name)) };
export const sha256 = (input: Buffer | string) => createHash('sha256').update(input).digest('hex');
export const documentBytes = (value: unknown) => Buffer.from(canonicalJson(value, 'controlled document') + '\n');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function requireFact(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
function instant(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
export function verifiedMaster(reader: MasterReader, directory: string) {
  const report = reader.verify(directory);
  requireFact(report.ok && report.manifest && report.manifestSha256 && SHA256_HEX.test(report.manifestSha256),
    'Retained master failed original-byte verification.');
  return { manifest: report.manifest, manifestSha256: report.manifestSha256, runOfRecord: !report.notRunOfRecord };
}

export const EDITION_TYPES = ['prospect-overview', 'supplier-qualification', 'sponsor-supplement'] as const;
const supplierOriginals = ['intended-use-and-approved-plan','risk-acceptance-and-traceability','executed-iq-oq-pq',
  'operational-controls-and-restore','training-population-and-qualification','deviations-and-release-disposition',
  'signature-configuration-and-independent-qa','effective-deployment-and-training-controls'] as const;
const sponsorOriginals = ['study-configuration-and-uat','site-delegation-and-training','interface-reconciliation-and-cutover','post-closure-access'] as const;
const originalIds = [...supplierOriginals,...sponsorOriginals,'owned-fixture-cleanup-and-disposition'] as const;
type OriginalId = typeof originalIds[number];
const deployPins = ['parentManifestSha256','releaseIdentityHash','configurationSha256','apiImageSha256','webAssetSha256','buildReceiptSha256',
  'routeObservationSha256','configurationObservationSha256','waiverObservationSha256','importPolicySha256'] as const;
type DeploymentReadback = Record<typeof deployPins[number],string> & {
  contract:'validation-effective-deployment/1'; observedAt:string; reviewDueAt:string;
  trainingRoute:'native-edc-proxy'|'direct-training-service'|'disabled';
  clinicalDuty:'enforced'|'waived'|'mixed'|'procedure'; importedStudyDuty:'enforced'|'exempt'|'mixed'|'procedure';
};
export interface CopySelection {
  editionId: string; recipientId: string; preparedAt: string; reviewDueAt: string;
  audience: typeof EDITION_TYPES[number]; predecessorSha256: string | null;
  controlledOriginals?: Partial<Record<OriginalId,string>>;
  deployment?: DeploymentReadback;
  cleanup?: {contract:'qualification-cleanup/1';projectId:string;packageId:string;parentManifestSha256:string;authorizationSha256:string;
    releaseIdentityHash:string;approvedPlanSha256:string;observedAt:string;reconciliationOriginalSha256:string;disposition:'reconciled'};
  programScope?: ProgramScope;
}
export function parseSelection(raw: unknown): CopySelection {
  const v = strictObject(raw, 'Copy selection', ['editionId','recipientId','preparedAt','reviewDueAt','audience','predecessorSha256'], ['controlledOriginals','deployment','programScope','cleanup']);
  requireFact(typeof v.editionId === 'string' && uuid.test(v.editionId) && typeof v.recipientId === 'string' && uuid.test(v.recipientId)
    && instant(v.preparedAt) && instant(v.reviewDueAt) && v.preparedAt < v.reviewDueAt
    && EDITION_TYPES.some(t => t === v.audience) && (v.predecessorSha256 === null || typeof v.predecessorSha256 === 'string'
    && SHA256_HEX.test(v.predecessorSha256)), 'Invalid recipient, edition, classification, predecessor or review dates.');
  requireFact(v.programScope===undefined || isProgramScope(v.programScope),'Invalid program scope.');
  if (v.controlledOriginals !== undefined) {
    const pins = strictObject(v.controlledOriginals, 'Controlled original pins', [], originalIds);
    requireFact(Object.values(pins).every(value => typeof value === 'string' && SHA256_HEX.test(value)), 'Invalid controlled original digest.');
  }
  if (v.cleanup!==undefined) {
    const c=strictObject(v.cleanup,'Controlled fixture cleanup',['contract','projectId','packageId','parentManifestSha256','authorizationSha256','releaseIdentityHash',
      'approvedPlanSha256','observedAt','reconciliationOriginalSha256','disposition']);
    requireFact(c.contract==='qualification-cleanup/1' && c.disposition==='reconciled' && typeof c.projectId==='string' && uuid.test(c.projectId)
      && typeof c.packageId==='string' && uuid.test(c.packageId) && instant(c.observedAt)
      && ['parentManifestSha256','authorizationSha256','releaseIdentityHash','approvedPlanSha256','reconciliationOriginalSha256'].every(k=>typeof c[k]==='string' && SHA256_HEX.test(c[k] as string))
      && isRecord(v.controlledOriginals) && v.controlledOriginals['owned-fixture-cleanup-and-disposition']===sha256(documentBytes(c)),'Fixture cleanup original is invalid or unbound.');
  }
  if (v.deployment !== undefined) {
    const d = strictObject(v.deployment,'Deployment readback',['contract','observedAt','reviewDueAt','trainingRoute','clinicalDuty','importedStudyDuty',...deployPins]);
    requireFact(d.contract === 'validation-effective-deployment/1' && deployPins.every(key => typeof d[key] === 'string' && SHA256_HEX.test(d[key] as string))
      && instant(d.observedAt) && instant(d.reviewDueAt) && d.observedAt <= v.preparedAt && v.preparedAt < d.reviewDueAt
      && ['native-edc-proxy','direct-training-service','disabled'].includes(String(d.trainingRoute)) && ['enforced','waived','mixed','procedure'].includes(String(d.clinicalDuty))
      && ['enforced','exempt','mixed','procedure'].includes(String(d.importedStudyDuty)) && isRecord(v.controlledOriginals)
      && v.controlledOriginals['effective-deployment-and-training-controls'] === sha256(documentBytes(d)), 'Invalid, stale or unbound deployment readback.');
  }
  return v as unknown as CopySelection;
}
const RESPONSIBILITIES = {
  supplierQA: ['Release scope, risk and requirements disposition', 'Installation, operational and performance qualification',
    'SOPs, audit review, clock, access, supplier oversight and archive/restore evidence', 'Deviation closure, signatures and change control'],
  sponsor: ['Study configuration, UAT and cutover', 'Site delegation and training, interface reconciliation and post-closure access'],
  documentControl: ['Recipient authorization, external issue, delivery record and retrieval of earlier editions'],
};
const ISSUE_REQUIREMENTS = {
  master: VALIDATION_PACKAGE_REQUIREMENT.requirementId, copy: 'validation-recipient-copy',
} as const;
const trace = PART11_MAPPINGS.find(mapping => mapping.section === '11.10(b)')!;
const controlledIndex = ['01-applicability-assessment','02-validation-plan','03-user-requirements-spec','04-functional-requirements-spec',
  '05-risk-assessment','06-traceability-matrix','07-iq-protocol','08-oq-protocol','09-pq-protocol','10-deviation-log','11-capa-records',
  '12-validation-summary','13-sop-gap-analysis','15-training-matrix','16-release-gate-checklist'];
/** The offered configuration the master retained at creation (inputs/applicability-profile.json), read from its original bytes. */
function retainedProfile(reader: MasterReader, directory: string, manifest: PackageManifest): ApplicabilityProfile | undefined {
  const refs = manifest.inputs.filter(input => input.role === 'applicability-profile');
  if (!refs.length) return undefined;
  requireFact(refs.length === 1, 'Ambiguous retained applicability profile.');
  const bytes = reader.read(directory, refs[0].path);
  requireFact(sha256(bytes) === refs[0].sha256, 'Retained applicability profile changed since master verification.');
  return parseApplicabilityProfile(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')), 'Retained applicability profile');
}
/** Start from explicitly transferable fields. Raw originals, run labels and operator-supplied prose stay in the master. */
export function prepareCopy(directory: string, selection: CopySelection, reader: MasterReader = retainedMaster) {
  const copy = parseSelection(selection);
  const {manifest, manifestSha256, runOfRecord} = verifiedMaster(reader, directory);
  requireFact(copy.preparedAt >= new Date(manifest.sealedAt).toISOString(), 'Edition predates its sealed parent.');
  const release = manifest.releaseUnderTest;
  if (copy.deployment) {
    requireFact(copy.deployment.parentManifestSha256 === manifestSha256 && copy.deployment.releaseIdentityHash === release?.identityHash
      && copy.deployment.configurationSha256 === manifest.configurationUnderTest?.sha256, 'Deployment readback addresses another package, release or configuration.');
    if (release?.components.api.kind === 'image-id') requireFact(release.components.api.identity === 'sha256:' + copy.deployment.apiImageSha256,
      'Deployed API image contradicts the release identity.');
  }
  // A retained profile fixes what the qualified configuration offers: an edition cannot select more, and a capability
  // it does not offer is stated not offered rather than counted. Without one, every program capability stays required.
  const profile = retainedProfile(reader, directory, manifest);
  if (profile && copy.programScope) requireFact(scopePrograms(copy.programScope).every(program => scopeIncludes(profile.programScope, program)),
    'The edition selects a program the qualified configuration does not offer.');
  const ta3Inventory = capabilityApplicability(profile, 'ta3-inspection-inventory');
  const ta3Reconstruction = capabilityApplicability(profile, 'ta3-deviation-reconstruction');
  const exampleId = trace.testCaseIds[0];
  const samples: { runnerOutcome: 'passed'|'failed'|'pending'; originalRecordSha256: string }[] = [];
  const ta3Oq = new Set<string>(TA3_OQ_CASES.map(c=>c.id));
  const imports = [...(copy.programScope?.includes('ta3') && ta3Reconstruction.state==='required' ? TA3_PQ_CASES.map(c=>c.id) : []),
    ...(copy.programScope?.includes('pilot') ? PILOT_PQ_CASES.map(c=>c.id) : [])];
  const expectedCases = (category:typeof manifest.categories[number]['category']) => {
    if (category==='benchmark' && copy.programScope) return imports;
    const cases = EXPECTED_CASES[category] ?? [];
    return category==='oq' && copy.programScope && !copy.programScope.includes('ta3') ? cases.filter(id=>!ta3Oq.has(id)) : cases;
  };
  const selectedCategories=manifest.categories.filter(c=>!copy.programScope || (c.category!=='benchmark' || imports.length>0)
    && (c.category!=='p13' || copy.programScope.includes('pilot')));
  const qualification = selectedCategories.map(category => {
    const relative = 'evidence/' + category.category + '/' + category.category + '-results.json';
    const file = manifest.files.find(entry => entry.path === relative);
    requireFact(file,'Category evidence file missing from the master.');
    const bytes = reader.read(directory, relative);
    requireFact(sha256(bytes) === file.sha256 && bytes.length === file.bytes, 'Original changed since master verification.');
    const records: unknown = JSON.parse(bytes.toString('utf8'));
    requireEvidenceResults(records, relative);
    const counts = {passed:0,failed:0,pending:0};
    const scopedRecords=records.filter(r=>!copy.programScope || (category.category!=='benchmark' || imports.includes(r.testCaseId))
      && (category.category!=='oq' || copy.programScope.includes('ta3') || !ta3Oq.has(r.testCaseId) && !r.testCaseId.startsWith('OQ-TA3')));
    for (const result of scopedRecords) {
      const pinned = release && result.releaseUnderTest && canonicalJson(releaseStamp(release), 'release') === canonicalJson(result.releaseUnderTest, 'stamp');
      const state = caseState(result);
      const outcome = state === 'passed' && !pinned ? 'pending' : state;
      counts[outcome]++;
      if (category.category === 'oq' && result.testCaseId === exampleId) samples.push({runnerOutcome: outcome,
        originalRecordSha256: sha256(canonicalJson(result, 'original record'))});
    }
    const expected = expectedCases(category.category);
    const recorded = new Set(scopedRecords.map(r => r.testCaseId));
    const missingCases = expected.filter(id => !recorded.has(id)).length;
    return {category:category.category,total:scopedRecords.length,reportedPassed:scopedRecords.filter(r=>r.passed).length,requiredCases:expected.length,missingCases,...counts};

  });
  for (const category of ['iq','oq','pq','benchmark'] as const) {
    if (category==='benchmark' && !imports.length) continue;
    if (qualification.some(c => c.category === category)) continue;
    const expected = expectedCases(category).length;
    qualification.push({category,total:0,reportedPassed:0,passed:0,failed:0,pending:0,requiredCases:expected,missingCases:expected});
  }
  const holds: string[] = [];
  if (manifest.synthetic) holds.push('Synthetic engineering evidence');
  if (!manifest.executed) holds.push('No qualification executed');
  if (!release || !manifest.target?.observedAt || !manifest.executor || !runOfRecord) holds.push('Release execution provenance incomplete');
  if (!manifest.configurationUnderTest || manifest.configurationUnderTest.mismatches.length) holds.push('Target configuration unconfirmed');
  if (!copy.deployment) holds.push('Build receipts, listener route, effective configuration, duty waivers and imported-study exemptions remain unconfirmed.');
  else {
    if (copy.deployment.trainingRoute !== 'native-edc-proxy') holds.push('The selected training route does not establish native proxy controls.');
    if (copy.deployment.clinicalDuty !== 'enforced' || copy.deployment.importedStudyDuty !== 'enforced') holds.push('Universal clinical duty enforcement cannot be concluded for this scope. Review the controlled waivers, import exemptions and procedures.');
  }
  const inventory = manifest.configurationUnderTest?.flags.INSPECTION_COPY_TA3_INVENTORY;
  const ta3Edition = copy.programScope===undefined || copy.programScope.includes('ta3');
  if (ta3Edition) holds.push(ta3Inventory.state==='not-offered' ? notOfferedStatement(ta3Inventory)
    : inventory === false ? 'W-1 inspection inventory declared disabled. QA confirms the scope exclusion.'
    : 'W-1 inspection inventory requires its release-bound suite 18 case and original-row evidence.');
  if (ta3Edition) holds.push(ta3Reconstruction.state==='not-offered' ? notOfferedStatement(ta3Reconstruction)
    : 'O-7 deviation performance claims require the retained scorer, reconstruction and PQT-001 through PQT-006; QA determines applicability.');
  for (const category of ['iq','oq','pq',...(imports.length?['benchmark']:[])] as const) {
    const run = qualification.find(c => c.category === category);
    if (!run || !run.total || run.failed || run.pending || run.missingCases) holds.push(category.toUpperCase() + ' requires case reconciliation and controlled disposition');
  }
  return { contract: 'validation-recipient-copy/2' as const, product: 'AccuraTrial Electronic Data Capture System',
    intendedUse: 'Supplier validation evidence for electronic clinical trial data capture within the selected release and sponsor-defined study workflows.',
    owner: 'Supplier QA and document control', classification: manifest.synthetic ? 'Synthetic engineering example · Unissued' : 'Recipient edition prepared for document control',
    evidenceClass: manifest.synthetic ? 'synthetic' as const : 'release-observations' as const, selection: copy,
    parent: {manifestSha256, packageHash: manifest.packageHash, releaseIdentityHash: release?.identityHash ?? null},
    index: [...controlledIndex,...(copy.programScope?.includes('ta3') ? ['22-platform-validation-summary'] : []),
      ...(copy.programScope?.includes('pilot') ? ['23-pilot-validation-plan'] : [])].map(documentId => ({documentId, originalSha256: manifest.files.find(f => f.path === documentId + '.md')?.sha256 ?? null})),
    controls: RESPONSIBILITIES, qualification, limitations: holds,
    sampleTrace: {regulatorySection: trace.section, control: trace.title, caseId: exampleId, sample: samples[0] ?? null,
      originalFileSha256: manifest.files.find(f => f.path === 'evidence/oq/oq-results.json')?.sha256 ?? null,
      disposition: 'Consult the controlled QA disposition for this requirement and evidence.'},
    inspection: 'Supplier QA controls access to the original signed records and the sealed qualification package.',
    authorization: 'Issue and delivery are governed separately. Verify the exact edition and parent against the controlled disclosure record.' };
}
/** Printable representation derived exclusively from the same constrained projection as the JSON edition. */
type RecipientEdition = ReturnType<typeof prepareCopy>;
type ArchivedV1 = Omit<RecipientEdition,'contract'|'evidenceClass'> & {contract:'validation-recipient-copy/1'};
export function readableCopy(copy: RecipientEdition | ArchivedV1): Buffer {
  const s=copy.selection;
  const synthetic = 'evidenceClass' in copy && copy.evidenceClass === 'synthetic';
  const heading = synthetic ? '# Synthetic engineering example · Unissued' : '# AccuraTrial EDC validation evidence';
  const passLabel = synthetic ? 'Passing observations (synthetic)' : 'Passed with release identity';
  const lines = [heading, '', (synthetic ? copy.product : copy.classification) + ' · ' + s.audience, '',
    '| Edition | Recipient reference | Prepared (UTC) | Review due (UTC) |',
    '|---|---|---|---|', `| ${s.editionId} | ${s.recipientId} | ${s.preparedAt} | ${s.reviewDueAt} |`, '',
    ...(s.programScope ? ['Selected program scope: '+PROGRAM_SCOPE_LABELS[s.programScope]+'.',''] : []),
    copy.intendedUse, '', '**Release identity SHA-256** ' + (copy.parent.releaseIdentityHash ?? 'Unconfirmed'),
    '', '**Sealed parent manifest SHA-256** ' + copy.parent.manifestSha256,
    '', '**Package SHA-256** ' + copy.parent.packageHash,
    ...(s.predecessorSha256 ? ['', '**Predecessor copy SHA-256** ' + s.predecessorSha256] : []),
    '', '## Qualification observed', '', `| Category | Records | ${passLabel} | Failed | Pending records | Required cases | Unobserved cases |`,
    '|---|---:|---:|---:|---:|---:|---:|', ...copy.qualification.map(r=>`| ${r.category} | ${r.total} | ${r.passed} | ${r.failed} | ${r.pending} | ${r.requiredCases || '—'} | ${r.requiredCases ? r.missingCases : '—'} |`),
    '', '## Limitations and open decisions', '', ...copy.limitations.map(l=>'- ' + l),
    '', '## Control trace', '', `Section ${copy.sampleTrace.regulatorySection} · ${copy.sampleTrace.control} · Case ${copy.sampleTrace.caseId}`,
    '', (synthetic ? 'Synthetic case observation: ' : 'Observed result: ') + (copy.sampleTrace.sample?.runnerOutcome ?? 'Unexecuted'),
    '', 'Retained record SHA-256: ' + (copy.sampleTrace.sample?.originalRecordSha256 ?? 'Unavailable'),
    '', 'Original results file SHA-256: ' + (copy.sampleTrace.originalFileSha256 ?? 'Unavailable'), '', copy.sampleTrace.disposition,
    '', '## Responsibilities', '', '| Accountable party | Responsibilities |', '|---|---|',
    ...Object.entries(copy.controls).map(([role,items])=>`| ${({supplierQA:'Supplier QA',sponsor:'Sponsor',documentControl:'Document control'})[role as keyof typeof copy.controls]} | ${items.join('. ')} |`),
    '', '## Controlled index', '', '| Document | Original SHA-256 |', '|---|---|',
    ...copy.index.map(row=>`| ${row.documentId} | ${row.originalSha256 ?? 'Unavailable'} |`),
    ...Object.entries(s.controlledOriginals ?? {}).map(([id,hash])=>`| ${id} | ${hash} |`),
    ...(s.deployment ? ['', 'The observed training route is ' + s.deployment.trainingRoute + '. Clinical duty is ' + s.deployment.clinicalDuty
      + '. Imported-study duty is ' + s.deployment.importedStudyDuty + '. Configuration review is due ' + s.deployment.reviewDueAt + '.'] : []),
    '', '## Verification and custody', '', copy.inspection, '', copy.authorization, '',
    'Ask document control to compare the SHA-256 of this exact file with the independently approved filing. The reproducible projection is identified by SHA-256 ' + sha256(documentBytes(copy)) + '.'];
  return Buffer.from(lines.join('\n') + '\n','utf8');
}
export function verifyCopy(bytes: Buffer, directory: string, selection: CopySelection, reader: MasterReader = retainedMaster) {
  const expected = prepareCopy(directory, selection, reader);
  const representation = documentBytes(expected).equals(bytes) ? 'json' : readableCopy(expected).equals(bytes) ? 'markdown' : null;
  requireFact(representation, 'Recipient copy bytes differ from the selected edition and parent.');
  return {copy: expected, representation, sha256: sha256(bytes)};
}
export function verifyPriorEdition(previous: {directory:string; bytes:Buffer; selection:CopySelection}, next: {directory:string; bytes:Buffer; selection:CopySelection},
  reader: MasterReader = retainedMaster) {
  const oldEdition = prepareCopy(previous.directory,previous.selection,reader);
  const {evidenceClass, ...versioned} = oldEdition;
  const legacy: ArchivedV1 = {...versioned,contract:'validation-recipient-copy/1',classification:'Controlled recipient copy'};
  requireFact([documentBytes(oldEdition),readableCopy(oldEdition),documentBytes(legacy),readableCopy(legacy)].some(b => b.equals(previous.bytes)),
    'Predecessor edition differs from its verified parent.');
  const old = {sha256:sha256(previous.bytes)};
  const current = verifyCopy(next.bytes,next.directory,next.selection,reader);
  requireFact(next.selection.predecessorSha256 === old.sha256 && previous.selection.editionId !== next.selection.editionId
    && previous.selection.recipientId === next.selection.recipientId && previous.selection.audience === next.selection.audience
    && previous.selection.preparedAt <= next.selection.preparedAt, 'Edition history does not match the retained predecessor.');
  return {status:'verified-retained-edition-chain',predecessorSha256:old.sha256,successorSha256:current.sha256};
}

/** Reads the actual IL completeness endpoint. Its transport authenticates the server and the authorized reader. */
export interface FilingReader { readonly origin?: string; completeness(projectId: string): Promise<unknown> }
export function httpFilings(origin: string, token: string, get: typeof fetch = fetch): FilingReader {
  const base = new URL(origin);
  requireFact(base.protocol === 'https:' && !base.username && !base.password && base.pathname === '/' && !base.search && !base.hash && token.trim(),
    'Configure the trusted HTTPS eTMF origin and read credential.');
  return {origin:base.origin,async completeness(projectId) {
    requireFact(uuid.test(projectId), 'A project UUID is required.');
    const response = await get(new URL('/api/projects/' + projectId + '/tmf/completeness', base),
      {headers: {authorization: 'Bearer ' + token, accept: 'application/json'}, redirect: 'error', signal: AbortSignal.timeout(15000)});
    requireFact(response.ok, 'eTMF completeness read failed.');
    return response.json();
  }};
}
function one(rows: unknown, predicate: (row: Record<string, unknown>) => boolean, message: string) {
  requireFact(Array.isArray(rows), message);
  const matches = rows.filter(isRecord).filter(predicate);
  requireFact(matches.length === 1, message);
  return matches[0];
}
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
function verifiedOriginal(census: Record<string,unknown>, hash: string): void {
  const record=one(census.originalChecks,r=>r.contentHash===hash,'Independent original-byte check is missing or ambiguous for a cited proof.');
  requireFact(nonempty(record.documentId) && record.valid===true,'Independent original-byte check failed for a cited proof.');
}
function signedAssignment(census: Record<string, unknown>, requirement: string, expectedHash: string, excludedReviewer?:string) {
  const slot = one(census.requirements, r => r.requirementId === requirement, 'Missing or ambiguous policy requirement.');
  const binding = slot.binding;
  requireFact(slot.status === 'satisfied' && Array.isArray(slot.holds) && !slot.holds.length && isRecord(slot.scope) && slot.scope.level === 'platform'
    && slot.contentHash === expectedHash && nonempty(slot.documentId) && isRecord(binding) && isRecord(binding.action)
    && binding.action.kind === 'document' && binding.action.requirementId === requirement && nonempty(binding.action.versionLabel)
    && nonempty(binding.action.effectiveDate) && nonempty(binding.proposalId) && nonempty(binding.proposedBy)
    && typeof binding.proposalHash === 'string' && SHA256_HEX.test(binding.proposalHash), 'Policy assignment does not bind this original.');
  one(census.originalChecks, r => r.documentId === slot.documentId && r.contentHash === expectedHash && r.valid === true,
    'Controlled original failed readback.');
  const entry = one(census.proposals, r => isRecord(r.proposal) && r.proposal.proposalId === binding.proposalId, 'Missing or ambiguous decision history.');
  const decision = entry.decision;
  requireFact(entry.stale === false && canonicalJson(entry.proposal, 'proposal') === canonicalJson(binding, 'binding')
    && isRecord(decision) && decision.decision === 'approved' && decision.proposalId === binding.proposalId
    && decision.proposalHash === binding.proposalHash && decision.sourceHash === binding.sourceHash && nonempty(binding.sourceHash)
    && nonempty(decision.decisionId) && nonempty(decision.reviewedBy) && decision.reviewedBy !== binding.proposedBy,
    'Missing independent current approval of this assignment.');
  const sig = decision.signature;
  requireFact(isRecord(sig) && sig.contract === 'intelligence-tmf-decision-signature/1' && sig.authenticationMethod === 'verified_session'
    && sig.signerUserId === decision.reviewedBy && nonempty(sig.signerPrintedName) && instant(sig.signingTimestamp)
    && sig.signingTimestamp === decision.reviewedAt && sig.meaningOfSignature === 'REVIEW_APPROVAL' && nonempty(sig.signatureStatement)
    && nonempty(sig.signatureSessionId) && nonempty(sig.issuer) && Number.isSafeInteger(sig.authenticationTime)
    && sig.signedEntityType === 'tmf-document-assignment' && sig.signedEntityId === binding.proposalId
    && sig.signedRecordHash === 'sha256:' + binding.proposalHash && sig.signedSourceHash === decision.sourceHash, 'Unverified or unbound eTMF decision signature.');
  requireFact(excludedReviewer===undefined || excludedReviewer!==decision.reviewedBy,'Controlled approval requires an independent reviewer.');
  return {decisionId: decision.decisionId, reviewedAt: sig.signingTimestamp};
}
export async function readControlledRunApprovals(reader: FilingReader, project: string, authorizationHash:string,planHash:string,createdAt:string,operator:string) {
  const census=await reader.completeness(project);
  requireFact(isRecord(census) && census.projectId===project && census.scopeAuthority==='independently-approved-policy','Controlled target policy unavailable.');
  const plan=signedAssignment(census,'validation-intended-use-and-approved-plan',planHash,operator);
  const permit=signedAssignment(census,'validation-isolated-qualification-environment',authorizationHash,operator);
  requireFact(plan.reviewedAt<createdAt && permit.reviewedAt<createdAt && plan.decisionId!==permit.decisionId,'Controlled qualification requires independent approval before execution.');
  return {decisionId:permit.decisionId,planDecisionId:plan.decisionId};
}
async function verifyControlledHistory(directory:string, master:MasterReader, manifest:PackageManifest, parentHash:string, selection:CopySelection,
  project:string, reader:FilingReader, census:Record<string,unknown>) {
  const original=(file:string) => {
    const source=manifest.files.filter(f=>f.path===file);
    requireFact(source.length===1,'Missing or ambiguous controlled original: '+file);
    const bytes=master.read(directory,file);
    requireFact(bytes.length===source[0].bytes && sha256(bytes)===source[0].sha256,'Controlled original failed byte readback.');
    return bytes;
  };
  const input=(role:string) => {
    const refs=manifest.inputs.filter(i=>i.role===role);
    requireFact(refs.length===1,'Missing or ambiguous controlled input: '+role);
    const bytes=original(refs[0].path);
    requireFact(sha256(bytes)===refs[0].sha256,'Controlled input digest changed.');
    return bytes;
  };
  const cleanup=selection.cleanup;
  requireFact(cleanup && selection.controlledOriginals?.['owned-fixture-cleanup-and-disposition'],'Controlled fixture cleanup, reconciliation and independent disposition are required.');
  const parse=(bytes:Buffer):unknown=>JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  const prefix='evidence/controlled-qualification/';
  const authBytes=input('controlled-qualification');
  const plan=parseQualificationPlanReference(parse(input('qualification-plan-reference')),'Frozen plan reference');
  const markerBytes=original(prefix+'observed-environment.json');
  const received=parse(original(prefix+'admission.json'));
  const trust=strictObject(parse(original(prefix+'qa-trust-profile.json')),'Archived QA trust profile',['contract','projectId','tmfOrigin','targetOrigins']);
  requireFact(isRecord(received) && instant(received.authorizedAt) && typeof received.operatorUser==='string' && Array.isArray(received.oqSuites)
    && received.oqSuites.every(n=>Number.isInteger(n)) && Array.isArray(received.categories) && received.categories.every(c=>typeof c==='string'),
    'Controlled admission is missing required execution evidence.');
  const release=manifest.releaseUnderTest, target=manifest.target;
  requireFact(release && release.target && target && manifest.executor && plan.projectId===project && plan.releaseIdentityHash===release.identityHash
    && trust.contract==='controlled-qualification-trust/1' && trust.projectId===project && typeof reader.origin==='string' && trust.tmfOrigin===reader.origin
    && Array.isArray(trust.targetOrigins) && trust.targetOrigins.includes(target.baseUrl) && target.observedAt===release.target.observedAt
    && received.authorizedAt>=release.target.observedAt && received.authorizedAt<=manifest.sealedAt,'Controlled execution target, authority or chronology conflicts with its master.');
  const observedCategories=manifest.categories.filter(c=>c.total>0).map(c=>c.category).sort();
  requireFact([...received.categories].sort().join(',')===observedCategories.join(','),'Controlled execution categories do not match the retained run.');
  const configHash=sha256(input('target-configuration'));
  requireFact(manifest.configurationUnderTest?.sha256===configHash && manifest.framework.commit===release.framework.commit && manifest.framework.dirty===false,
    'Controlled configuration or framework release differs from the sealed master.');
  const {admitControlledRun,parseControlledRun}=await import('./controlled-qualification');
  const recovered=await admitControlledRun(authBytes,{release,target:target.baseUrl,createdAt:manifest.createdAt,now:new Date(received.authorizedAt),
    executor:manifest.executor.name,operator:received.operatorUser,project,planHash:plan.approvedPlanSha256,configHash,
    categories:received.categories as string[],oqSuites:received.oqSuites as number[],ta3PlanHash:manifest.inputs.some(i=>i.role==='ta3-oq-plan')?sha256(input('ta3-oq-plan')):null},
    {approve:(project,authorization,plan,created,operator)=>readControlledRunApprovals(reader,project,authorization,plan,created,operator),readMarker:async()=>markerBytes});
  requireFact(canonicalJson(received,'stored receipt')===canonicalJson(recovered.receipt,'reconstructed receipt') && manifest.sealedAt<recovered.receipt.eligibleUntil,
    'Controlled qualification was not completed under its selected grant.');
  requireFact(cleanup.projectId===project && cleanup.packageId===manifest.packageId && cleanup.parentManifestSha256===parentHash
    && cleanup.releaseIdentityHash===release.identityHash && cleanup.approvedPlanSha256===plan.approvedPlanSha256 && cleanup.authorizationSha256===sha256(authBytes)
    && cleanup.observedAt>=manifest.sealedAt,'Fixture cleanup does not address this package, release, grant and protocol.');
  verifiedOriginal(census,cleanup.reconciliationOriginalSha256);
  return parseControlledRun(parse(authBytes),'Verified permit').operatorPrincipalId;
}
export async function checkFiling(directory: string, bytes: Buffer, selection: CopySelection, projectId: string, reader: FilingReader,
  now: Date, master: MasterReader = retainedMaster, delivered?: unknown) {
  const checked = verifyCopy(bytes, directory, selection, master);
  requireFact(uuid.test(projectId) && selection.preparedAt <= now.toISOString() && (delivered !== undefined || now.toISOString() < selection.reviewDueAt),
    'Edition is outside its review window.');
  const census = await reader.completeness(projectId);
  requireFact(isRecord(census) && census.projectId === projectId && census.scopeAuthority === 'independently-approved-policy',
    'eTMF readback does not match the selected project and policy.');
  const {manifest,runOfRecord} = verifiedMaster(master,directory);
  let controlledOperator: string | undefined;
  const exclusions: {capability: string; finding: string; sha256: string; approval: ReturnType<typeof signedAssignment>}[] = [];
  if (selection.audience !== 'prospect-overview') {
    requireFact(!manifest.synthetic && manifest.executed && runOfRecord && manifest.executor && observedComponentTuple(manifest.releaseUnderTest) === 'matched'
      && manifest.target?.observedAt && manifest.configurationUnderTest && !manifest.configurationUnderTest.mismatches.length, 'Release and study dossiers require a selected run of record.');
    requireFact(['iq','oq','pq'].every(name=>checked.copy.qualification.some(r=>r.category===name && r.total>0 && r.passed>0)),
      'The dossier requires release-bound observations from each IQ, OQ and PQ population.');
    requireFact(selection.programScope,'Select the offered EDC, TA3 and pilot scope explicitly.');
    if (selection.programScope.includes('ta3') || selection.programScope.includes('pilot')) {
      requireFact(checked.copy.index.filter(i=>i.documentId.startsWith('22-') || i.documentId.startsWith('23-')).every(i=>i.originalSha256),
        'The selected program has no retained appendix.');
    }
    // An excluded optional capability of a selected program closes only with QA's independent approval of the exact
    // exclusion original before execution began; its digest in the profile alone is a placeholder.
    const profile = retainedProfile(master, directory, manifest);
    for (const capability of PROGRAM_CAPABILITIES) {
      const applicability = capabilityApplicability(profile, capability.id);
      if (applicability.state !== 'not-offered' || applicability.basis !== 'excluded' || !scopeIncludes(selection.programScope, capability.program)) continue;
      const approval = signedAssignment(census, capabilityExclusionRequirement(capability.id), applicability.exclusionRecordSha256);
      requireFact(approval.reviewedAt < new Date(manifest.createdAt).toISOString(), 'An optional capability exclusion must be independently approved before execution began.');
      exclusions.push({capability: capability.id, finding: capability.finding, sha256: applicability.exclusionRecordSha256, approval});
    }
    const authorization=manifest.inputs.find(i=>i.role==='controlled-qualification');
    if (authorization) {
      controlledOperator=await verifyControlledHistory(directory,master,manifest,checked.copy.parent.manifestSha256,selection,projectId,reader,census);
    }
    requireFact(selection.deployment && (delivered !== undefined || now.toISOString() < selection.deployment.reviewDueAt), 'A current controlled deployment and training policy readback is required.');
  }
  const required = selection.audience === 'prospect-overview' ? [] : selection.audience === 'supplier-qualification' ? supplierOriginals : [...supplierOriginals,...sponsorOriginals];
  for (const id of required) requireFact(selection.controlledOriginals?.[id], 'Missing controlled original for ' + id + '.');
  const parentApproval = signedAssignment(census, ISSUE_REQUIREMENTS.master, checked.copy.parent.manifestSha256);
  const editionApproval = signedAssignment(census, ISSUE_REQUIREMENTS.copy, checked.sha256);
  const originals = Object.entries(selection.controlledOriginals ?? {}).map(([id, hash]) => {
    const approval = signedAssignment(census, 'validation-' + id, hash!,id==='owned-fixture-cleanup-and-disposition'?controlledOperator:undefined);
    if (id==='owned-fixture-cleanup-and-disposition') requireFact(selection.cleanup && approval.reviewedAt>=selection.cleanup.observedAt,'Cleanup approval predates its run or reconciliation.');
    if (id === 'intended-use-and-approved-plan') {
      const reference = manifest.inputs.find(input => input.role === 'qualification-plan-reference');
      requireFact(reference, 'The run did not retain its preapproved plan reference.');
      const source = master.read(directory,reference.path);
      requireFact(sha256(source) === reference.sha256, 'Retained plan reference bytes changed.');
      const plan = parseQualificationPlanReference(JSON.parse(source.toString('utf8').replace(/^\uFEFF/,'')),'Retained plan reference');
      requireFact(plan.projectId === projectId && plan.releaseIdentityHash === manifest.releaseUnderTest?.identityHash
        && plan.approvedPlanSha256 === hash && approval.reviewedAt < new Date(manifest.createdAt).toISOString(),
        'The plan must address this release and project and be independently approved before execution began.');
    }
    requireFact(approval.reviewedAt <= editionApproval.reviewedAt, 'Controlled original was approved after the edition.');
    return {id, sha256: hash, approval};
  });
  if (selection.deployment) {
    for (const key of ['buildReceiptSha256','routeObservationSha256','configurationObservationSha256','waiverObservationSha256','importPolicySha256'] as const) {
      verifiedOriginal(census,selection.deployment[key]);
    }
  }
  requireFact(parentApproval.decisionId !== editionApproval.decisionId && parentApproval.reviewedAt <= editionApproval.reviewedAt
    && editionApproval.reviewedAt >= selection.preparedAt && editionApproval.reviewedAt <= now.toISOString(), 'Filing approval chronology conflicts with this edition.');
  let deliveryProof: {receiptSha256: string; deliveredAt: string; approval: ReturnType<typeof signedAssignment>} | null = null;
  if (delivered !== undefined) {
    const entry = strictObject(delivered, 'Delivery record', ['contract','editionId','recipientId','copySha256','parentManifestSha256','deliveredAt','deliveryEvidenceSha256']);
    requireFact(entry.contract === 'validation-delivery-record/1' && entry.editionId === selection.editionId && entry.recipientId === selection.recipientId
      && entry.copySha256 === checked.sha256 && entry.parentManifestSha256 === checked.copy.parent.manifestSha256 && instant(entry.deliveredAt)
      && editionApproval.reviewedAt <= entry.deliveredAt && entry.deliveredAt <= now.toISOString() && entry.deliveredAt < selection.reviewDueAt
      && (!selection.deployment || entry.deliveredAt < selection.deployment.reviewDueAt)
      && typeof entry.deliveryEvidenceSha256 === 'string' && SHA256_HEX.test(entry.deliveryEvidenceSha256), 'Delivery record conflicts with the authorized edition.');
    const receiptSha256 = sha256(documentBytes(entry));
    verifiedOriginal(census,entry.deliveryEvidenceSha256);
    const approval = signedAssignment(census, 'validation-recipient-delivery', receiptSha256);
    requireFact(entry.deliveredAt <= approval.reviewedAt && approval.reviewedAt <= now.toISOString(), 'Delivery attestation chronology is inconsistent.');
    deliveryProof = {receiptSha256, deliveredAt: entry.deliveredAt, approval};
  }
  return {contract: 'validation-disclosure-readback/1', status: deliveryProof ? 'controlled-delivery-record-verified' : 'signed-assignments-verified', projectId,
    parentManifestSha256: checked.copy.parent.manifestSha256, recipientCopySha256: checked.sha256,
    recipientId: selection.recipientId, editionId: selection.editionId, parentApproval, editionApproval, originals,
    ...(exclusions.length ? {capabilityExclusions: exclusions} : {}), checkedAt: now.toISOString(), delivery: deliveryProof};
}
