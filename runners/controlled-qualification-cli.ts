import * as fs from 'node:fs';
import * as path from 'node:path';
import { httpFilings, readControlledRunApprovals, sha256 } from './client-validation';
import { strictObject } from './evidence-capture';
import { qaRetentionRoot, parseQualificationPlanReference, type EvidencePackage, type PackageInputRole } from './evidence-package';
import { admitControlledRun, httpsMarker, type QualificationAuthority } from './controlled-qualification';
import { type ReleaseIdentity } from './release-identity';

function trustedAuthority(origin: string): QualificationAuthority {
  const filings = httpFilings(origin, process.env.VALIDATION_TMF_TOKEN ?? '');
  return { approve: (...args) => readControlledRunApprovals(filings, ...args), readMarker: httpsMarker() };
}
export function controlledDestination(selected:string,target:string) {
  const configured=process.env.VALIDATION_QA_ROOT;
  const audience=process.env.VALIDATION_TMF_ORIGIN;
  if (!configured || !path.isAbsolute(configured) || !audience || new URL(audience).protocol !== 'https:' || new URL(audience).origin !== audience) {
    throw new Error('Controlled qualification requires an independently managed QA root and HTTPS credential audience.');
  }
  if (new URL(target).protocol!=='https:' || new URL(target).origin!==target) throw new Error('Controlled target must be an exact HTTPS origin.');
  const root=fs.realpathSync(configured);
  let existing=path.resolve(selected);
  while (!fs.existsSync(existing) && path.dirname(existing)!==existing) existing=path.dirname(existing);
  const nearest=qaRetentionRoot(fs.realpathSync(existing));
  if (!nearest || fs.realpathSync(nearest)!==root || qaRetentionRoot(root)!==root) {
    throw new Error('Selected output is outside the independently managed QA root.');
  }
  const trustPath=path.join(root,'CONTROLLED-QUALIFICATION-TRUST.json');
  if (fs.realpathSync(trustPath)!==trustPath) throw new Error('Controlled trust profile must reside in the managed QA root.');
  const trustBytes=fs.readFileSync(trustPath);
  const trust=strictObject(JSON.parse(trustBytes.toString('utf8').replace(/^\uFEFF/,'')),'QA trust profile',['contract','projectId','tmfOrigin','targetOrigins']);
  if (trust.contract!=='controlled-qualification-trust/1' || trust.tmfOrigin!==audience || audience===target || !Array.isArray(trust.targetOrigins)
      || !trust.targetOrigins.includes(target)) throw new Error('Target or credential audience is outside the managed QA trust profile.');
  return {root,trustBytes,trust:{projectId:trust.projectId,tmfOrigin:audience}};
}
type RunOptions = { target: string; executor: string; operator: string; categories: string[]; oqSuites: number[] };
export async function admitRetainedRun(pkg: EvidencePackage, release: ReleaseIdentity, options: RunOptions,
  connect: (origin: string) => QualificationAuthority = trustedAuthority, now: Date = new Date()) {
  if (pkg.synthetic || pkg.sealed || pkg.frameworkAtStart.dirty !== false || !pkg.frameworkAtStart.commit || pkg.frameworkAtStart.commit!==release.framework.commit || pkg.executor?.name !== options.executor) {
    throw new Error('Controlled run requires a new clean independent QA package and named executor.');
  }
  const bytes = (role: PackageInputRole) => {
    const input = pkg.inputs.find(i => i.role === role);
    if (!input) throw new Error('Missing retained ' + role + '.');
    const original = fs.readFileSync(path.join(pkg.dir, input.path));
    if (sha256(original) !== input.sha256) throw new Error('Retained ' + role + ' changed.');
    return original;
  };
  const plan = parseQualificationPlanReference(JSON.parse(bytes('qualification-plan-reference').toString('utf8').replace(/^\uFEFF/, '')), 'Retained qualification plan');
  if (plan.releaseIdentityHash !== release.identityHash) throw new Error('Frozen qualification plan addresses another release.');
  const {root,trustBytes,trust}=controlledDestination(pkg.dir,options.target);
  if (trust.projectId !== plan.projectId) throw new Error('Selected project is outside the managed QA trust profile.');
  const authority = connect(trust.tmfOrigin);
  const configHash = sha256(bytes('target-configuration'));
  const ta3PlanHash = pkg.inputs.some(i => i.role === 'ta3-oq-plan') ? sha256(bytes('ta3-oq-plan')) : null;
  const context = {...options, release, now, createdAt:pkg.createdAt, project:plan.projectId, planHash:plan.approvedPlanSha256, configHash, ta3PlanHash};
  const {receipt, markerBytes} = await admitControlledRun(bytes('controlled-qualification'),context,authority);
  // An accepted permit starts at most one attempt in this governed root, including after a process interruption.
  const grants = path.join(root, 'controlled-qualification-grants');
  fs.mkdirSync(grants, { recursive: true });
  if (fs.realpathSync(grants) !== grants) throw new Error('Controlled grant ledger must reside in the governed root.');
  try {
    fs.writeFileSync(path.join(grants, receipt.authorizationHash + '.json'), JSON.stringify({packageId:pkg.packageId, authorizedAt:receipt.authorizedAt, authorizationHash:receipt.authorizationHash}) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('This controlled run permit has already been consumed.');
    throw e;
  }
  const directory = path.join(pkg.dir, 'evidence', 'controlled-qualification');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'qa-trust-profile.json'), trustBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(directory, 'observed-environment.json'), markerBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(directory, 'admission.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  return receipt;
}
