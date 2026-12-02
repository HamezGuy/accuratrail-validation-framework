import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {createPackage,sealPackage,SYNTHETIC_ROOT_MARKER,verifyPackage} from '../runners/evidence-package';
import {saveEvidence,setEvidenceMarking} from '../runners/evidence-capture';
import {checkFiling,readControlledRunApprovals,documentBytes,httpFilings,parseSelection,prepareCopy,retainedMaster,sha256,verifyCopy,verifyPriorEdition,type CopySelection,type FilingReader,type MasterReader} from '../runners/client-validation';
import {assessChange,CHANGE_DOMAINS} from '../runners/continuing-qualification';
import {main} from '../scripts/client-validation';
import {releaseIdentityFromInputs,observeTargetVersion,releaseStamp,type ReleaseIdentity} from '../runners/release-identity';
import {temporaryCheckout,temporaryDirectory} from './generated-documents';
import {APPLICABILITY_PROFILE_REQUIRED,capabilityApplicability,parseApplicabilityProfile} from '../runners/applicability-profile';

const secret = 'private-fixture-only@example.invalid';
const project = '2d5dcd99-af80-4590-b134-35aa24fb2e84';
const selection: CopySelection = {editionId: 'c39eb693-b22b-4056-b5c8-476cb1ed5e7c',recipientId:'83fa681a-b26d-4821-a650-ddbb3ad56406',
  audience:'prospect-overview',preparedAt:'2090-01-01T00:00:00.000Z',reviewDueAt:'2090-12-01T00:00:00.000Z',predecessorSha256:null};
const reviewedAt = '2090-01-01T03:00:00.000Z';
function sealed(t: TestContext, plan?: Record<string,string>, release?:ReleaseIdentity) {
  const root = temporaryDirectory(t,'validation-client-');
  fs.writeFileSync(path.join(root,SYNTHETIC_ROOT_MARKER),'Synthetic test');
  const ref = path.join(root,'plan-reference.json');
  if (plan) fs.writeFileSync(ref, JSON.stringify(plan));
  const pkg = createPackage({retainRoot:path.join(root,'runs','validation-packages'),version:'private-label',executed:true,
    qualificationReleaseHash:plan?.releaseIdentityHash, inputs:plan?[{role:'qualification-plan-reference',file:ref}]:[],
    syntheticBasis:['synthetic-qualification'],frameworkCheckout:temporaryCheckout(t,'validation-client-framework-')});
  t.after(() => setEvidenceMarking(undefined));
  saveEvidence(pkg.dir,'oq',[{testCaseId:'OQ-032',timestamp:new Date().toISOString(),method:'GET',endpoint:secret,
    responseStatus:200,responseBody:{answerKey:secret},passed:true,notes:secret,...(release?{releaseUnderTest:releaseStamp(release)}:{})}]);
  if (release) for (const [category,prefix] of [['iq','IQ'],['pq','PQ'],['security','SEC'],['dr','DR'],['performance','PERF']] as const) saveEvidence(pkg.dir,category,[{testCaseId:prefix+'-001',
    timestamp:new Date().toISOString(),method:'GET',endpoint:'/fixture-only',responseStatus:200,responseBody:{},passed:true,notes:'Synthetic',releaseUnderTest:releaseStamp(release)}]);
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
  const target='https://edc.fixture.invalid';
  const selected=releaseIdentityFromInputs(reported);
  const read=await observeTargetVersion({...selected,framework:{...selected.framework,commit:'f'.repeat(40),dirty:false}},target,async()=>Response.json({release:reported}));
  const executionStart='2080-01-01T10:00:00.000Z', healthAt='2080-01-01T10:01:00.000Z', admittedAt='2080-01-01T10:02:00.000Z',sealedAt='2080-01-01T14:00:00.000Z';
  const release={...read,target:{...read.target!,observedAt:healthAt}};
  const planHash = sha256('intended-use-and-approved-plan');
  const ref = {contract:'qualification-plan-reference/1',projectId:project,releaseIdentityHash:release.identityHash,approvedPlanSha256:planHash};
  const pkg=sealed(t,ref,release), verified=verifyPackage(pkg.dir);
  const configBytes=documentBytes({contract:'validation-target-configuration/1',target,source:{path:'fixture-config',sha256:sha256('fixture-config')},
    declaredBy:'operator',declaredAt:executionStart,flags:{}});
  const configHash=sha256(configBytes);
  const reader: MasterReader={...retainedMaster,verify:()=>({...verified,manifest:{...verified.manifest!,synthetic:false,
    releaseUnderTest:release,framework:{...verified.manifest!.framework,commit:release.framework.commit!,dirty:false},createdAt:executionStart,sealedAt,executor:{name:'operator',osAccount:null},target:{baseUrl:target,observedAt:healthAt,reportedVersion:'1'},
    configurationUnderTest:{contract:'validation-target-configuration/1',sha256:configHash,flags:{},mismatches:[]}}})};
  const deployment:NonNullable<CopySelection['deployment']>={contract:'validation-effective-deployment/1',parentManifestSha256:pkg.pin,releaseIdentityHash:release.identityHash,
    configurationSha256:configHash,apiImageSha256:sha256('image'),webAssetSha256:sha256('web'),buildReceiptSha256:sha256('attestation'),
    routeObservationSha256:sha256('listener'),configurationObservationSha256:sha256('effective-config'),waiverObservationSha256:sha256('waiver'),
    importPolicySha256:sha256('import-policy'),observedAt,reviewDueAt:'2090-06-01T00:00:00.000Z',trainingRoute:'direct-training-service',clinicalDuty:'mixed',importedStudyDuty:'exempt'};
  const required=['intended-use-and-approved-plan','risk-acceptance-and-traceability','executed-iq-oq-pq','operational-controls-and-restore',
    'training-population-and-qualification','deviations-and-release-disposition','signature-configuration-and-independent-qa'];
  const originals={...Object.fromEntries(required.map(key=>[key,sha256(key)])),'effective-deployment-and-training-controls':sha256(documentBytes(deployment))};
  const s:CopySelection={...selection,programScope:'edc',audience:'supplier-qualification',deployment,controlledOriginals:originals};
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
  // A TA3 dossier whose qualified configuration excludes O-7 files only with QA's prior approval of the exact exclusion original.
  const exclusion=sha256('o7-exclusion-original'),profileBytes=documentBytes({contract:'validation-applicability-profile/1',programScope:'edc-ta3',
    optionalCapabilities:{'ta3-deviation-reconstruction':{disposition:'excluded',exclusionRecordSha256:exclusion}}});
  const profileReader:MasterReader={read:(dir,file)=>file==='inputs/applicability-profile.json'?profileBytes:reader.read(dir,file),verify:dir=>{
    const report=reader.verify(dir),manifest=report.manifest!;
    return {...report,manifest:{...manifest,inputs:[...manifest.inputs,{role:'applicability-profile',path:'inputs/applicability-profile.json',sha256:sha256(profileBytes),originalPath:'fixed'}],
      files:[...manifest.files,{path:'22-platform-validation-summary.md',sha256:sha256('appendix'),bytes:8}]}};
  }};
  const ta3Selection:CopySelection={...s,programScope:'edc-ta3'},ta3Bytes=documentBytes(prepareCopy(pkg.dir,ta3Selection,profileReader));
  const ta3Entries=[...entries.filter(e=>e.requirement.requirementId!=='validation-recipient-copy'),proposal('validation-recipient-copy',sha256(ta3Bytes))];
  const ta3Filings:FilingReader={completeness:async()=>({...completeness(ta3Entries),originalChecks:[...completeness(ta3Entries).originalChecks,
    ...(await etmf.completeness(project) as ReturnType<typeof completeness>).originalChecks.filter(r=>r.documentId.endsWith('Sha256'))]})};
  const fileTa3=()=>checkFiling(pkg.dir,ta3Bytes,ta3Selection,project,ta3Filings,new Date(reviewedAt),profileReader);
  await assert.rejects(fileTa3(),/policy requirement/);
  ta3Entries.push(proposal('validation-capability-exclusion-ta3-deviation-reconstruction',exclusion,reviewedAt));
  await assert.rejects(fileTa3(),/before execution began/);
  ta3Entries[ta3Entries.length-1]=proposal('validation-capability-exclusion-ta3-deviation-reconstruction',exclusion,'2000-01-01T00:00:00.000Z');
  assert.deepEqual((await fileTa3()).capabilityExclusions?.map(e=>[e.capability,e.finding,e.sha256]),[['ta3-deviation-reconstruction','O-7',exclusion]]);
  assert.equal('capabilityExclusions' in await checkFiling(pkg.dir,bytes,s,project,etmf,new Date(reviewedAt),reader),false);
  await assert.rejects(checkFiling(pkg.dir,bytes,s,project,etmf,new Date('2090-07-01T00:00:00.000Z'),reader),/current controlled/);
  assert.throws(()=>prepareCopy(pkg.dir,{...s,deployment:{...deployment,clinicalDuty:'enforced'}},reader),/unbound/);
  await assert.rejects(checkFiling(pkg.dir,bytes,s,project,{completeness:async()=>completeness(entries)},new Date(reviewedAt),reader),/cited proof/);
  const categories=['iq','oq','pq','security','dr','performance'],markerExpires='2081-01-02T00:00:00.000Z',permitExpires='2081-01-05T00:00:00.000Z';
  const marker={contract:'qualification-environment/1',origin:target,environmentId:'qa-fixture',releaseIdentityHash:release.identityHash,configurationSha256:configHash,
    environment:'isolated-production-equivalent',dataClass:'owned-synthetic',ownedStudyScope:'dedicated-tenant',permittedOperator:'fixture-login',cleanupRequired:true,expiresAt:markerExpires};
  let markerBytes=documentBytes(marker);
  let permit={contract:'controlled-qualification/1',projectId:project,releaseIdentityHash:release.identityHash,approvedPlanSha256:planHash,
    configurationSha256:configHash,markerSha256:sha256(markerBytes),beginAt:'2000-01-01T00:00:00.000Z',expiresAt:permitExpires,
    targetOrigin:target,environmentId:'qa-fixture',executor:'operator',operatorUser:'fixture-login',operatorPrincipalId:'fixture-operator-id',
    categories,ta3PlanSha256:null,oqSuites:[1,2]};
  const permitHash=sha256(documentBytes(permit)),grant=proposal('validation-isolated-qualification-environment',permitHash,'2000-01-01T00:00:00.000Z');
  const receipt={contract:'controlled-qualification-admission/1',purpose:'release-qualification',dataClass:'owned-synthetic',authorizedAt:admittedAt,projectId:project,
    targetOrigin:target,environmentId:'qa-fixture',operatorUser:'fixture-login',executor:'operator',categories,oqSuites:[1,2],decisionId:grant.proposal.decision.decisionId,
    planDecisionId:'decision-validation-intended-use-and-approved-plan',authorizationHash:permitHash,releaseIdentityHash:release.identityHash,
    configurationSha256:configHash,markerSha256:sha256(markerBytes),eligibleUntil:markerExpires};
  const permitPath='inputs/controlled-qualification.json',configPath='inputs/target-configuration.json',obs='evidence/controlled-qualification/';
  const originalsAt=()=>new Map<string,Buffer>([[permitPath,documentBytes(permit)],[configPath,configBytes],[obs+'admission.json',documentBytes(receipt)],
    [obs+'observed-environment.json',markerBytes],[obs+'qa-trust-profile.json',documentBytes({contract:'controlled-qualification-trust/1',
      projectId:project,tmfOrigin:'https://tmf.fixture.invalid',targetOrigins:[target]})]]);
  const controlledReader:MasterReader={read:(dir,file)=>originalsAt().get(file) ?? reader.read(dir,file),verify:dir=>{
    const report=reader.verify(dir),manifest=report.manifest!;
    return {...report,manifest:{...manifest,inputs:[...manifest.inputs,{role:'controlled-qualification',path:permitPath,sha256:sha256(documentBytes(permit)),originalPath:'fixed'},
      {role:'target-configuration',path:configPath,sha256:configHash,originalPath:'fixed'}],
      files:[...manifest.files,...[...originalsAt()].map(([path,bytes])=>({path,sha256:sha256(bytes),bytes:bytes.length}))]}};
  }};
  await assert.rejects(checkFiling(pkg.dir,bytes,s,project,etmf,new Date(reviewedAt),controlledReader),/fixture cleanup/);
  const cleanup:NonNullable<CopySelection['cleanup']>={contract:'qualification-cleanup/1',projectId:project,packageId:verified.manifest!.packageId,
    parentManifestSha256:pkg.pin,authorizationSha256:permitHash,releaseIdentityHash:release.identityHash,approvedPlanSha256:planHash,observedAt:sealedAt,
    reconciliationOriginalSha256:sha256('witnessed owned fixture readback'),disposition:'reconciled'};
  const clean=sha256(documentBytes(cleanup)),controlledSelection={...s,cleanup,controlledOriginals:{...originals,'owned-fixture-cleanup-and-disposition':clean}};
  const controlledBytes=documentBytes(prepareCopy(pkg.dir,controlledSelection,controlledReader));
  const cleanupEntry=proposal('validation-owned-fixture-cleanup-and-disposition',clean);
  const controlEntries=entries.filter(e=>e.requirement.requirementId!=='validation-recipient-copy').concat(grant,proposal('validation-recipient-copy',sha256(controlledBytes)),cleanupEntry);
  const controlFilings:FilingReader={origin:'https://tmf.fixture.invalid',completeness:async()=>({
    ...completeness(controlEntries),originalChecks:[...completeness(controlEntries).originalChecks,...(await etmf.completeness(project) as ReturnType<typeof completeness>).originalChecks
      .filter(r=>r.documentId.endsWith('Sha256')),{documentId:'cleanup-original',contentHash:cleanup.reconciliationOriginalSha256,valid:true}]})};
  const file=()=>checkFiling(pkg.dir,controlledBytes,controlledSelection,project,controlFilings,new Date(reviewedAt),controlledReader);
  assert.equal((await file()).originals.length,9,'an executed run can be reviewed after its permit expires');
  const duplicate:FilingReader={origin:controlFilings.origin,completeness:async()=>{
    const original=await controlFilings.completeness(project) as ReturnType<typeof completeness>;
    return {...original,originalChecks:[...original.originalChecks,{documentId:'different-cleanup',contentHash:cleanup.reconciliationOriginalSha256,valid:true}]};
  }};
  await assert.rejects(checkFiling(pkg.dir,controlledBytes,controlledSelection,project,duplicate,new Date(reviewedAt),controlledReader),/ambiguous/);
  const realStamp=receipt.eligibleUntil;receipt.eligibleUntil=permitExpires;
  await assert.rejects(file(),/not completed/);receipt.eligibleUntil=realStamp;
  markerBytes=Buffer.from('marker');await assert.rejects(file(),/marker changed/);
  const oldMarker=permit.markerSha256;
  permit.markerSha256=sha256(markerBytes);
  const grantIndex=controlEntries.indexOf(grant);
  controlEntries[grantIndex]=proposal('validation-isolated-qualification-environment',sha256(documentBytes(permit)),'2000-01-01T00:00:00.000Z');
  await assert.rejects(file(),/marker is invalid JSON/);
  controlEntries[grantIndex]=grant;permit.markerSha256=oldMarker;markerBytes=documentBytes(marker);
  const truePurpose=receipt.purpose;receipt.purpose='engineering';await assert.rejects(file(),/not completed/);receipt.purpose=truePurpose;
  const wrongClean={...cleanup,packageId:project};
  const wrongSelection={...controlledSelection,cleanup:wrongClean,controlledOriginals:{...originals,'owned-fixture-cleanup-and-disposition':sha256(documentBytes(wrongClean))}};
  await assert.rejects(checkFiling(pkg.dir,documentBytes(prepareCopy(pkg.dir,wrongSelection,controlledReader)),wrongSelection,project,controlFilings,new Date(reviewedAt),controlledReader),/does not address/);
  const decision=cleanupEntry.proposal.decision;
  const independentReviewer=decision.reviewedBy;
  decision.reviewedBy=decision.signature.signerUserId=permit.operatorPrincipalId;
  await assert.rejects(file(),/independent reviewer/);
  decision.reviewedBy=decision.signature.signerUserId=independentReviewer;
  cleanupEntry.proposal.decision.reviewedAt=cleanupEntry.proposal.decision.signature.signingTimestamp=admittedAt;
  await assert.rejects(file(),/predates/);
  const planIndex = entries.findIndex(e => e.requirement.requirementId === 'validation-intended-use-and-approved-plan');
  const priorApproval = entries[planIndex];
  entries[planIndex] = proposal('validation-intended-use-and-approved-plan',planHash,reviewedAt);
  await assert.rejects(checkFiling(pkg.dir,bytes,s,project,etmf,new Date(reviewedAt),reader),/before execution/);
  entries[planIndex] = priorApproval;
  entries.pop();
  await assert.rejects(checkFiling(pkg.dir,bytes,s,project,etmf,new Date(reviewedAt),reader),/policy requirement/);
});

test('scope selects the specified program denominators, package index and qualification limitations',t=>{
  const pkg=sealed(t);
  const edc=prepareCopy(pkg.dir,{...selection,programScope:'edc'});
  const ta3=prepareCopy(pkg.dir,{...selection,programScope:'edc-ta3'});
  const pilot=prepareCopy(pkg.dir,{...selection,programScope:'edc-pilot'});
  assert.equal(edc.qualification.find(r=>r.category==='oq')?.requiredCases,205);
  assert.equal(ta3.qualification.find(r=>r.category==='oq')?.requiredCases,244);
  assert.equal(ta3.qualification.find(r=>r.category==='benchmark')?.requiredCases,6);
  assert.ok(pilot.qualification.find(r=>r.category==='benchmark')!.requiredCases>21);
  assert.ok(!edc.index.some(i=>/^(22|23)-/.test(i.documentId)));
  assert.ok(ta3.index.some(i=>i.documentId==='22-platform-validation-summary'));
  assert.ok(pilot.index.some(i=>i.documentId==='23-pilot-validation-plan'));
  assert.ok(!edc.limitations.some(l=>/W-1|O-7/.test(l)));
  assert.ok(ta3.limitations.some(l=>/O-7/.test(l)));
});

test('the applicability profile disposes of each optional program capability explicitly, and a retained exclusion is reported not offered, never passed',t=>{
  const schema=JSON.parse(fs.readFileSync(path.join(__dirname,'..','contracts','validation-applicability-profile-v1.schema.json'),'utf8'));
  assert.deepEqual(schema.required,[...APPLICABILITY_PROFILE_REQUIRED]);
  const exclusion=sha256('o7-exclusion-original');
  const excluded={contract:'validation-applicability-profile/1',programScope:'edc-ta3',
    optionalCapabilities:{'ta3-deviation-reconstruction':{disposition:'excluded',exclusionRecordSha256:exclusion}}};
  assert.throws(()=>parseApplicabilityProfile({...excluded,optionalCapabilities:{}}),/offered or excluded explicitly/);
  assert.throws(()=>parseApplicabilityProfile({...excluded,programScope:'edc'}),/not an optional capability of the edc scope/);
  assert.throws(()=>parseApplicabilityProfile({...excluded,optionalCapabilities:{'ta3-deviation-reconstruction':{disposition:'excluded',exclusionRecordSha256:'placeholder'}}}),/exclusionRecordSha256/);
  assert.throws(()=>parseApplicabilityProfile({...excluded,optionalCapabilities:{'ta3-deviation-reconstruction':{disposition:'offered',exclusionRecordSha256:exclusion}}}),/unknown member/);
  assert.deepEqual(['ta3-inspection-inventory','ta3-deviation-reconstruction'].map(id=>capabilityApplicability(undefined,id as 'ta3-inspection-inventory').state),['required','required']);
  const edcOnly=parseApplicabilityProfile({contract:'validation-applicability-profile/1',programScope:'edc',optionalCapabilities:{}});
  assert.deepEqual(['ta3-inspection-inventory','ta3-deviation-reconstruction'].map(id=>capabilityApplicability(edcOnly,id as 'ta3-inspection-inventory').state),['not-offered','not-offered']);
  const master=(profile:unknown)=>{
    const root=temporaryDirectory(t,'validation-profile-'),file=path.join(root,'profile.json');
    fs.writeFileSync(path.join(root,SYNTHETIC_ROOT_MARKER),'Synthetic test');
    fs.writeFileSync(file,JSON.stringify(profile));
    const pkg=createPackage({retainRoot:path.join(root,'runs','validation-packages'),version:'profile-label',executed:true,inputs:[{role:'applicability-profile',file}],
      syntheticBasis:['synthetic-qualification'],frameworkCheckout:temporaryCheckout(t,'validation-profile-framework-')});
    t.after(()=>setEvidenceMarking(undefined));
    saveEvidence(pkg.dir,'oq',[{testCaseId:'OQ-032',timestamp:new Date().toISOString(),method:'GET',endpoint:'/fixture-only',responseStatus:200,responseBody:{},passed:true,notes:'Synthetic'}]);
    sealPackage(pkg);
    return pkg.dir;
  };
  const ta3=prepareCopy(master(excluded),{...selection,programScope:'edc-ta3'});
  assert.equal(ta3.qualification.find(r=>r.category==='benchmark'),undefined,'the excluded O-7 cases are neither required nor counted');
  assert.ok(ta3.limitations.some(l=>l.startsWith('O-7 ')&&l.includes('is not offered: excluded')&&l.includes(exclusion)&&l.includes('not a pass')),ta3.limitations.join('\n'));
  assert.ok(ta3.limitations.includes('W-1 inspection inventory requires its release-bound suite 18 case and original-row evidence.'));
  const core=master({contract:'validation-applicability-profile/1',programScope:'edc',optionalCapabilities:{}});
  assert.throws(()=>prepareCopy(core,{...selection,programScope:'edc-ta3'}),/does not offer/);
  assert.ok(prepareCopy(core,selection).limitations.filter(l=>/^(W-1|O-7) .* is not offered: the declared EDC only scope/.test(l)).length===2);
});

test('controlled qualification authority requires both exact independent signatures before start and separates the operator from QA', async()=>{
  const permit=sha256('fixture-permit'),plan=sha256('fixture-plan');
  const entries=[proposal('validation-isolated-qualification-environment',permit,'2000-01-01T00:00:00.000Z'),
    proposal('validation-intended-use-and-approved-plan',plan,'2000-01-01T00:00:00.000Z')];
  const reader:FilingReader={completeness:async()=>completeness(entries)};
  assert.ok((await readControlledRunApprovals(reader,project,permit,plan,reviewedAt,'operator-principal')).decisionId);
  await assert.rejects(readControlledRunApprovals(reader,project,permit,plan,reviewedAt,'reviewer'),/independent/);
  await assert.rejects(readControlledRunApprovals(reader,project,permit,plan,'1999-01-01T00:00:00.000Z','operator-principal'),/before execution/);
  await assert.rejects(readControlledRunApprovals(reader,project,sha256('wrong permit'),plan,reviewedAt,'operator-principal'),/bind this original/);
  entries[0].proposal.decision.signature.authenticationMethod='unverified';
  await assert.rejects(readControlledRunApprovals(reader,project,permit,plan,reviewedAt,'operator-principal'),/signature/);
});

test('the controlled transport confines each credential and request to its authorized origin and lifetime',async t=>{
  const {qualificationFetch,withControlledTarget}=await import('../runners/qualification-transport');
  const initial=globalThis.fetch; t.after(()=>{globalThis.fetch=initial;});
  const calls:{url:string;redirect?:string}[]=[];
  globalThis.fetch=async(input,init)=>{calls.push({url:input.toString(),redirect:init?.redirect});return Response.json({ok:true});};
  const origin='https://qualification.invalid';
  await withControlledTarget(origin,new Date(Date.now()+10000).toISOString(),async()=>{
    await qualificationFetch(origin+'/api/fixture',{headers:{Authorization:'Bearer fixture-only'}});
    await assert.rejects(qualificationFetch('https://other.invalid/api/fixture'),/outside/);
  });
  await assert.rejects(withControlledTarget(origin,new Date(Date.now()-1).toISOString(),()=>qualificationFetch(origin+'/api/fixture')),/window/);
  assert.deepEqual(calls,[{url:origin+'/api/fixture',redirect:'error'}]);
});
test('marker reader enforces its response bound and does not follow redirects',async()=>{
  const {httpsMarker,MARKER_PATH}=await import('../runners/controlled-qualification');
  const marker=Buffer.from('{"fixture":true}');
  const read=httpsMarker(async(url,options)=>{
    assert.equal(new URL(String(url)).pathname,MARKER_PATH);assert.equal(options?.redirect,'error');
    return new Response(marker);
  });
  assert.deepEqual(await read('https://qa.invalid'),marker);
  await assert.rejects(httpsMarker(async()=>new Response('x'.repeat(8193)))('https://qa.invalid'),/invalid size/);
  await assert.rejects(httpsMarker(async()=>new Response(null,{status:403}))('https://qa.invalid'),/unavailable/);
});

test('admission fails on an unobserved target, wrong case selection, changed or expired marker and mismatched effective configuration',async()=>{
  const {admitControlledRun} = await import('../runners/controlled-qualification');
  const components={api:'1'.repeat(40),ui:'2'.repeat(40),training:'3'.repeat(40),core:'none'};
  const declared=releaseIdentityFromInputs(components);
  const target='https://qual.fixture.invalid';
  const read=await observeTargetVersion({...declared,framework:{...declared.framework,dirty:false,commit:'4'.repeat(40)}},target,async()=>Response.json({release:components}));
  const observed={...read,target:{...read.target!,observedAt:'2090-06-05T17:59:30.000Z'}};
  const now=new Date('2090-06-05T18:00:00Z'), configHash=sha256('configuration');
  const expiresAt='2090-06-05T19:00:00.000Z',beginAt='2090-06-05T16:00:00.000Z';
  const c={release:observed,target,createdAt:'2090-06-05T17:59:00.000Z',now,executor:'Fixture operator',operator:'fixture-login',project,
    planHash:sha256('plan'),configHash,categories:['oq','security'],ta3PlanHash:null,oqSuites:[1,2]};
  const marker={contract:'qualification-environment/1',origin:target,environmentId:'fixture',releaseIdentityHash:observed.identityHash,configurationSha256:configHash,
    environment:'isolated-production-equivalent',dataClass:'owned-synthetic',ownedStudyScope:'dedicated-tenant',permittedOperator:c.operator,cleanupRequired:true,expiresAt};
  const bytes=(object:unknown)=>Buffer.from(JSON.stringify(object));
  const a={contract:'controlled-qualification/1',projectId:project,releaseIdentityHash:observed.identityHash,approvedPlanSha256:c.planHash,configurationSha256:c.configHash,
    markerSha256:sha256(bytes(marker)),beginAt,expiresAt,targetOrigin:target,environmentId:'fixture',executor:c.executor,operatorUser:c.operator,
    operatorPrincipalId:'synthetic-tmf-principal',categories:c.categories,ta3PlanSha256:null,oqSuites:c.oqSuites};
  const authority={approve:async()=>({decisionId:'fixture grant',planDecisionId:'fixture plan'}),readMarker:async()=>bytes(marker)};
  assert.equal((await admitControlledRun(bytes(a),c,authority)).receipt.dataClass,'owned-synthetic');
  for (const changed of [{release:declared},{release:{...observed,target:{...observed.target!,observedAt:'2000-01-01T00:00:00.000Z'}}},{release:{...observed,target:{...observed.target!,url:'https://other.invalid/health'}}},{operator:'other'},{oqSuites:[1]},{configHash:sha256('other')},{target:'https://other.invalid'}]) {
    await assert.rejects(admitControlledRun(bytes(a),{...c,...changed},authority),/do not match/);
  }
  await assert.rejects(admitControlledRun(bytes({...a,markerSha256:sha256('wrong')}),c,authority),/changed/);
  for (const m of [{...marker,environment:'production'},{...marker,configurationSha256:sha256('other')},{...marker,expiresAt:beginAt}]) {
    await assert.rejects(admitControlledRun(bytes({...a,markerSha256:sha256(bytes(m))}),c,{...authority,readMarker:async()=>bytes(m)}),/does not affirm/);
  }
});
