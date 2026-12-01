import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {createPackage,sealPackage,SYNTHETIC_ROOT_MARKER,verifyPackage} from '../runners/evidence-package';
import {saveEvidence,setEvidenceMarking} from '../runners/evidence-capture';
import {checkFiling,documentBytes,httpFilings,parseSelection,prepareCopy,retainedMaster,sha256,verifyCopy,verifyPriorEdition,type CopySelection,type FilingReader,type MasterReader} from '../runners/client-validation';
import {assessChange,CHANGE_DOMAINS} from '../runners/continuing-qualification';
import {main} from '../scripts/client-validation';
import {releaseIdentityFromInputs,observeTargetVersion} from '../runners/release-identity';
import {temporaryCheckout,temporaryDirectory} from './generated-documents';

const secret = 'private-fixture-only@example.invalid';
const project = '2d5dcd99-af80-4590-b134-35aa24fb2e84';
const selection: CopySelection = {editionId: 'c39eb693-b22b-4056-b5c8-476cb1ed5e7c',recipientId:'83fa681a-b26d-4821-a650-ddbb3ad56406',
  audience:'prospect-overview',preparedAt:'2090-01-01T00:00:00.000Z',reviewDueAt:'2090-12-01T00:00:00.000Z',predecessorSha256:null};
const reviewedAt = '2090-01-01T03:00:00.000Z';
function sealed(t: TestContext, plan?: Record<string,string>) {
  const root = temporaryDirectory(t,'validation-client-');
  fs.writeFileSync(path.join(root,SYNTHETIC_ROOT_MARKER),'Synthetic test');
  const ref = path.join(root,'plan-reference.json');
  if (plan) fs.writeFileSync(ref, JSON.stringify(plan));
  const pkg = createPackage({retainRoot:path.join(root,'runs','validation-packages'),version:'private-label',executed:true,
    qualificationReleaseHash:plan?.releaseIdentityHash, inputs:plan?[{role:'qualification-plan-reference',file:ref}]:[],
    syntheticBasis:['synthetic-qualification'],frameworkCheckout:temporaryCheckout(t,'validation-client-framework-')});
  t.after(() => setEvidenceMarking(undefined));
  saveEvidence(pkg.dir,'oq',[{testCaseId:'OQ-032',timestamp:new Date().toISOString(),method:'GET',endpoint:secret,
    responseStatus:200,responseBody:{answerKey:secret},passed:true,notes:secret}]);
  const result=sealPackage(pkg);
  return {root,dir:pkg.dir,pin:result.manifestSha256};
}
function proposal(requirementId: string, contentHash: string, approvalTime = reviewedAt) {
  const proposalHash = sha256(requirementId);
  const binding = {action:{kind:'document',requirementId,versionLabel:'1',effectiveDate:'2090-01-01'},proposalId:'proposal-'+requirementId,
    proposedBy:'validation-lead',proposalHash,sourceHash:sha256('state')};
  const decision = {decisionId:'decision-'+requirementId,decision:'approved',proposalId:binding.proposalId,proposalHash,
    sourceHash:binding.sourceHash,reviewedBy:'reviewer',reviewedAt:approvalTime,signature:{contract:'intelligence-tmf-decision-signature/1',
      signerUserId:'reviewer',signerPrintedName:'Fixture reviewer',signingTimestamp:approvalTime,meaningOfSignature:'REVIEW_APPROVAL',
      signatureStatement:'Approved fixture',authenticationMethod:'verified_session',signatureSessionId:'session',issuer:'fixture',authenticationTime:360,
      signedEntityType:'tmf-document-assignment',signedEntityId:binding.proposalId,signedRecordHash:'sha256:'+proposalHash,signedSourceHash:binding.sourceHash}};
  return {requirement:{requirementId,status:'satisfied',holds:[],scope:{level:'platform'},contentHash,documentId:requirementId,binding},
    proposal:{proposal:binding,decision,stale:false},original:{documentId:requirementId,contentHash,valid:true}};
}
function completeness(entries: ReturnType<typeof proposal>[]) {
  return {projectId:project,scopeAuthority:'independently-approved-policy',requirements:entries.map(e=>e.requirement),
    proposals:entries.map(e=>e.proposal),originalChecks:entries.map(e=>e.original)};
}
test('both master readers produce exactly the same allowlisted edition and reject mismatched originals', async t => {
  const pkg=sealed(t);
  const fake: MasterReader={verify:()=>verifyPackage(pkg.dir),read:(dir,name)=>Buffer.from(fs.readFileSync(path.join(dir,name)))};
  const copy=prepareCopy(pkg.dir,selection), bytes=documentBytes(copy);
  for (const reader of [retainedMaster,fake]) {
    assert.equal(verifyCopy(bytes,pkg.dir,selection,reader).sha256,sha256(bytes));
    assert.throws(()=>verifyCopy(Buffer.concat([bytes,Buffer.from(' ')]),pkg.dir,selection,reader),/bytes differ/);
    assert.throws(()=>verifyCopy(bytes,pkg.dir,{...selection,recipientId:selection.editionId},reader),/bytes differ/);
  }
  assert.ok(copy.limitations.includes('Synthetic engineering evidence'));
  assert.deepEqual(copy.qualification.filter(r=>r.requiredCases).map(r=>[r.category,r.requiredCases,r.missingCases]).sort(),[['iq',36,36],['oq',244,243],['pq',41,41]]);
  assert.ok(copy.limitations.includes('OQ requires case reconciliation and controlled disposition'));
  assert.equal(copy.sampleTrace.sample?.runnerOutcome,'pending');
  assert.doesNotMatch(bytes.toString(),/answerKey|private-fixture|private-label|acc_training|[A-Za-z]:\\/);
  assert.throws(()=>prepareCopy(pkg.dir,selection,{...fake,read:()=>Buffer.from('[]')}),/changed/);
  assert.throws(()=>parseSelection({...selection,notes:secret}));
  const output=path.join(pkg.root,'recipient.json'), selected=path.join(pkg.root,'selection.json');
  fs.writeFileSync(selected,JSON.stringify(selection));
  await main(['prepare',pkg.dir,selected,output]);
  await main(['verify',pkg.dir,selected,output]);
  const printable=path.join(pkg.root,'recipient.md');
  await main(['render',pkg.dir,selected,printable]);
  await main(['verify',pkg.dir,selected,printable]);
  const human=fs.readFileSync(printable);
  assert.match(human.toString(),/^# Synthetic engineering example · Unissued\r?\n/);
  assert.match(human.toString(),/Passing observations \(synthetic\)/);
  assert.doesNotMatch(human.toString(),/Controlled recipient copy|Passed with release identity|qualified release|^Observed result:/im);
  assert.equal(copy.evidenceClass,'synthetic');
  assert.doesNotMatch(human.toString(),/answerKey|private-fixture|private-label|acc_training|[A-Za-z]:\\/);
  assert.equal(verifyCopy(human,pkg.dir,selection).representation,'markdown');
  await assert.rejects(main(['prepare',pkg.dir,selected,output]),/EEXIST/);
  await assert.rejects(main(['prepare',pkg.dir,selected,path.join(pkg.dir,'new-copy')]),/outside/);
  assert.deepEqual(fs.readFileSync(output),bytes);
});
test('read-only eTMF adapter and alternate reader require the exact parent, edition, original and independent verified signatures',async t=>{
  const pkg=sealed(t),bytes=documentBytes(prepareCopy(pkg.dir,selection)),date=new Date('2090-02-01T00:00:00Z');
  const entries=[proposal('computerised-system-validation-package',pkg.pin),proposal('validation-recipient-copy',sha256(bytes))];
  const delivery={contract:'validation-delivery-record/1',editionId:selection.editionId,recipientId:selection.recipientId,
    parentManifestSha256:pkg.pin,copySha256:sha256(bytes),deliveredAt:reviewedAt,deliveryEvidenceSha256:sha256('courier receipt')};
  entries.push(proposal('validation-recipient-delivery',sha256(documentBytes(delivery))));
  const census=completeness(entries);
  census.originalChecks.push({documentId:'delivery-proof',contentHash:delivery.deliveryEvidenceSha256,valid:true});
  const read: FilingReader={completeness:async()=>census};
  let reads=0;
  const http=httpFilings('https://fixture.invalid','fixture-token',async(url,init)=>{
    assert.equal(String(url),'https://fixture.invalid/api/projects/'+project+'/tmf/completeness');
    assert.equal(init?.redirect,'error'); reads++;
    return Response.json(census);
  });
  for (const reader of [read,http]) {
    assert.equal((await checkFiling(pkg.dir,bytes,selection,project,reader,date)).status,'signed-assignments-verified');
    assert.equal((await checkFiling(pkg.dir,bytes,selection,project,reader,date,undefined,delivery)).status,'controlled-delivery-record-verified');
    await assert.rejects(checkFiling(pkg.dir,bytes,selection,project,reader,new Date(selection.reviewDueAt)),/window/);
    await assert.rejects(checkFiling(pkg.dir,bytes,selection,project,reader,date,undefined,{...delivery,recipientId:project}),/conflicts/);
  }
  assert.equal(reads,3);
  for (const change of ['original','signedHash','sameActor','attributed','stale','project','slot','duplicate','future']) {
    const invalid=structuredClone(census),entry=invalid.proposals[1];
    if (change==='original') invalid.originalChecks[1].valid=false;
    if (change==='signedHash') entry.decision.signature.signedRecordHash='sha256:'+pkg.pin;
    if (change==='sameActor') entry.decision.reviewedBy=entry.proposal.proposedBy;
    if (change==='attributed') entry.decision.signature.authenticationMethod='attributed_session';
    if (change==='stale') entry.stale=true;
    if (change==='project') invalid.projectId=selection.editionId;
    if (change==='slot') invalid.requirements[1].contentHash=pkg.pin;
    if (change==='duplicate') invalid.requirements.push(invalid.requirements[1]);
    if (change==='future') entry.decision.reviewedAt=entry.decision.signature.signingTimestamp='2091-01-01T00:00:00.000Z';
    await assert.rejects(checkFiling(pkg.dir,bytes,selection,project,{completeness:async()=>invalid},date),Error,change);
  }
  const supplier={...selection,audience:'supplier-qualification' as const};
  await assert.rejects(checkFiling(pkg.dir,documentBytes(prepareCopy(pkg.dir,supplier)),supplier,project,read,date),/run of record/);
  await assert.rejects(httpFilings('https://fixture.invalid','fixture',async()=>new Response(null,{status:403})).completeness(project),/failed/);
  assert.throws(()=>httpFilings('http://fixture.invalid','token'),/trusted HTTPS/);
});
test('compare sealed releases, preserve predecessor retrieval and leave missing change evidence unassessed',t=>{
  const previous=sealed(t),candidate=sealed(t);
  const baseline=(parentManifestSha256:string,model:string)=>({contract:'validation-change-baseline/1',parentManifestSha256,pins:{model,issuer:sha256('issuer')}});
  const before=baseline(previous.pin,sha256('model1')),after=baseline(candidate.pin,sha256('model2'));
  const report=assessChange(previous.dir,candidate.dir,before,after);
  assert.equal(report.domains.length,CHANGE_DOMAINS.length);
  assert.equal(report.domains.find(d=>d.domain==='model')?.status,'changed');
  assert.equal(report.domains.find(d=>d.domain==='issuer')?.status,'same-recorded-identity');
  assert.equal(report.domains.find(d=>d.domain==='binary')?.status,'unassessed');
  assert.throws(()=>assessChange(previous.dir,candidate.dir,after,before),/another retained master/);
  assert.throws(()=>assessChange(previous.dir,previous.dir),/distinct/);
  const old=documentBytes(prepareCopy(previous.dir,selection));
  const edition={...selection,editionId:project,predecessorSha256:sha256(old)};
  const prev={bytes:old,selection,directory:previous.dir};
  const next={bytes:documentBytes(prepareCopy(candidate.dir,edition)),selection:edition,directory:candidate.dir};
  assert.notEqual(verifyPriorEdition(prev,next).successorSha256,sha256(old));
  assert.throws(()=>verifyPriorEdition(next,prev),/predecessor/);
  assert.equal(verifyCopy(old,previous.dir,selection).sha256,sha256(old));
  const {evidenceClass,...v2} = prepareCopy(previous.dir,selection);
  const archived = documentBytes({...v2,contract:'validation-recipient-copy/1',classification:'Controlled recipient copy'});
  const upgraded = {...edition,predecessorSha256:sha256(archived)};
  const newBytes = documentBytes(prepareCopy(candidate.dir,upgraded));
  assert.equal(verifyPriorEdition({...prev,bytes:archived},{...next,selection:upgraded,bytes:newBytes}).predecessorSha256,sha256(archived));
  assert.throws(()=>verifyCopy(archived,previous.dir,selection),/differ/);

});

test('qualified release copies bind actual observations, dated configuration, waiver and intake policy, and every controlled original', async t=>{
  const observedAt='2089-12-31T00:00:00.000Z';
  const reported={api:'a'.repeat(40),ui:'b'.repeat(40),core:'none',training:'d'.repeat(40)};
  const release=await observeTargetVersion(releaseIdentityFromInputs(reported),'https://edc.fixture.invalid',async()=>Response.json({release:reported}));
  const planHash = sha256('intended-use-and-approved-plan');
  const ref = {contract:'qualification-plan-reference/1',projectId:project,releaseIdentityHash:release.identityHash,approvedPlanSha256:planHash};
  const pkg=sealed(t,ref), verified=verifyPackage(pkg.dir);
  const configHash=sha256('observed-config');
  const reader: MasterReader={...retainedMaster,verify:()=>({...verified,manifest:{...verified.manifest!,synthetic:false,
    releaseUnderTest:release,executor:{name:'operator',osAccount:null},target:{baseUrl:'https://edc.fixture.invalid',observedAt,reportedVersion:'1'},
    configurationUnderTest:{contract:'validation-target-configuration/1',sha256:configHash,flags:{},mismatches:[]}}})};
  const deployment:NonNullable<CopySelection['deployment']>={contract:'validation-effective-deployment/1',parentManifestSha256:pkg.pin,releaseIdentityHash:release.identityHash,
    configurationSha256:configHash,apiImageSha256:sha256('image'),webAssetSha256:sha256('web'),buildReceiptSha256:sha256('attestation'),
    routeObservationSha256:sha256('listener'),configurationObservationSha256:sha256('effective-config'),waiverObservationSha256:sha256('waiver'),
    importPolicySha256:sha256('import-policy'),observedAt,reviewDueAt:'2090-06-01T00:00:00.000Z',trainingRoute:'direct-training-service',clinicalDuty:'mixed',importedStudyDuty:'exempt'};
  const required=['intended-use-and-approved-plan','risk-acceptance-and-traceability','executed-iq-oq-pq','operational-controls-and-restore',
    'training-population-and-qualification','deviations-and-release-disposition','signature-configuration-and-independent-qa'];
  const originals={...Object.fromEntries(required.map(key=>[key,sha256(key)])),'effective-deployment-and-training-controls':sha256(documentBytes(deployment))};
  const s:CopySelection={...selection,audience:'supplier-qualification',deployment,controlledOriginals:originals};
  const copy=prepareCopy(pkg.dir,s,reader),bytes=documentBytes(copy);
  assert.ok(copy.limitations.some(r=>r.includes('Universal clinical duty')));
  assert.ok(copy.limitations.some(r=>r.includes('native proxy controls')));
  const entries=[proposal('computerised-system-validation-package',pkg.pin),proposal('validation-recipient-copy',sha256(bytes)),
    ...Object.entries(originals).map(([key,hash])=>proposal('validation-'+key,hash,key==='intended-use-and-approved-plan'?'2000-01-01T00:00:00.000Z':reviewedAt))];
  const etmf:FilingReader={completeness:async()=>{
    const census=completeness(entries);
    for (const key of ['buildReceiptSha256','routeObservationSha256','configurationObservationSha256','waiverObservationSha256','importPolicySha256'] as const) {
      census.originalChecks.push({documentId:key,contentHash:deployment[key],valid:true});
    }
    return census;
  }};
  assert.equal((await checkFiling(pkg.dir,bytes,s,project,etmf,new Date(reviewedAt),reader)).originals.length,8);
  await assert.rejects(checkFiling(pkg.dir,bytes,s,project,etmf,new Date('2090-07-01T00:00:00.000Z'),reader),/current controlled/);
  assert.throws(()=>prepareCopy(pkg.dir,{...s,deployment:{...deployment,clinicalDuty:'enforced'}},reader),/unbound/);
  await assert.rejects(checkFiling(pkg.dir,bytes,s,project,{completeness:async()=>completeness(entries)},new Date(reviewedAt),reader),/cited proof/);
  const planIndex = entries.findIndex(e => e.requirement.requirementId === 'validation-intended-use-and-approved-plan');
  const priorApproval = entries[planIndex];
  entries[planIndex] = proposal('validation-intended-use-and-approved-plan',planHash,reviewedAt);
  await assert.rejects(checkFiling(pkg.dir,bytes,s,project,etmf,new Date(reviewedAt),reader),/before execution/);
  entries[planIndex] = priorApproval;
  entries.pop();
  await assert.rejects(checkFiling(pkg.dir,bytes,s,project,etmf,new Date(reviewedAt),reader),/policy requirement/);
});
