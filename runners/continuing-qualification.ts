import { canonicalJson, strictObject } from './evidence-capture';
import { documentBytes, retainedMaster, sha256, verifiedMaster, type MasterReader } from './client-validation';
import { SHA256_HEX, releaseComponentNames } from './release-identity';
import { TARGET_CONFIGURATION_FLAG_NAMES } from './target-configuration';

const dependencies = {
  binary: ['Installation identity and release smoke tests', 'Affected OQ and PQ'],
  contract: ['Packed schema and DTO producer/consumer compatibility', 'Historical export replay'],
  schema: ['Migration, synthetic rollback and restore drill', 'Historical audit, signature and source readback'],
  flags: ['Installed flag observations and exposed routes', 'Affected intended-use workflows'],
  issuer: ['Issuer, revocation, identity binding and independent signature checks'],
  infrastructure: ['Installation, clock, access, retention, backup and measured restore'],
  model: ['Approved change, held-out evaluation, reviewer and publication controls'],
  prompt: ['Versioned evaluation, failure boundaries and human approval'],
  content: ['Content qualification, publication history, reassignment and duty impact'],
  integration: ['Scope, isolation, retry, revocation and reconciliation contract tests'],
} as const;
type Domain = keyof typeof dependencies;
export const CHANGE_DOMAINS = Object.keys(dependencies) as Domain[];
const external = ['schema','issuer','infrastructure','model','prompt','content','integration'] as const;
/** Supplemental pins come from a selected configuration/change record. Its custody is independently reviewed. */
export function parseBaseline(value: unknown, parentHash: string): Record<string, string | null> {
  const v = strictObject(value, 'Impact baseline', ['contract','parentManifestSha256','pins']);
  if (v.contract !== 'validation-change-baseline/1' || v.parentManifestSha256 !== parentHash) throw new Error('Impact baseline addresses another retained master.');
  const pins = strictObject(v.pins, 'Impact pins', [], external);
  for (const pin of Object.values(pins)) if (pin !== null && !(typeof pin === 'string' && SHA256_HEX.test(pin))) throw new Error('Invalid configuration identity digest.');
  return pins as Record<string,string|null>;
}
function state(directory: string, baseline: unknown, reader: MasterReader) {
  const {manifest,manifestSha256,runOfRecord} = verifiedMaster(reader,directory);
  const release = manifest.releaseUnderTest, config = manifest.configurationUnderTest;
  const packages = release?.apiContracts;
  const framework = manifest.framework.sharedTypes;
  const intact = packages?.status === 'resolved' && [packages.interop,packages.sharedTypes,framework].every(
    build => build && build.archiveSha256 && build.archiveSha256 === build.receiptSha256)
    && framework?.installed.manifestSha256 && framework.installed.manifestSha256 === framework.receiptManifestSha256;
  const compute = (v: unknown) => sha256(canonicalJson(v, 'impact identity'));
  const pins: Record<string,string|null> = baseline === undefined ? {} : parseBaseline(baseline,manifestSha256);
  const observed = release?.target;
  const installed = release && observed && observed.status >= 200 && observed.status < 300 && releaseComponentNames(release)
    .every(name => observed.release?.[name] === (release.components as Record<string,{identity:string}>)[name].identity);
  pins.binary = release && runOfRecord && installed ? release.identityHash : null;
  pins.contract = intact && packages?.status === 'resolved' ? compute([packages.interop.archiveSha256,packages.sharedTypes.archiveSha256,framework?.archiveSha256]) : null;
  pins.flags = config && !config.mismatches.length && TARGET_CONFIGURATION_FLAG_NAMES.every(flag => config.flags[flag] !== undefined)
    ? compute(config.flags) : null;
  return {manifestSha256, packageHash: manifest.packageHash, sealedAt: manifest.sealedAt, pins,
    baselineSha256: baseline === undefined ? null : sha256(documentBytes(baseline)),
    synthetic: manifest.synthetic, framework: manifest.framework.commit};
}
export function assessChange(previous: string, candidate: string, beforeBaseline?: unknown, afterBaseline?: unknown, reader: MasterReader = retainedMaster) {
  const before = state(previous,beforeBaseline,reader), after = state(candidate,afterBaseline,reader);
  if (before.manifestSha256 === after.manifestSha256 || Date.parse(before.sealedAt) > Date.parse(after.sealedAt)) {
    throw new Error('Select distinct predecessor and candidate packages in release order.');
  }
  const domains = CHANGE_DOMAINS.map(domain => {
    const oldPin = before.pins[domain] ?? null, newPin = after.pins[domain] ?? null;
    const status = !oldPin || !newPin ? 'unassessed' : oldPin === newPin ? 'same-recorded-identity' : 'changed';
    return {domain, previousSha256: oldPin, candidateSha256: newPin, status,
      action: status === 'same-recorded-identity' ? 'Independent applicability and cross-dependency review before reuse' : 'Resolve the impact and rerun applicable checks',
      qualification: dependencies[domain]};
  });
  return {contract: 'validation-change-assessment/1', disposition: 'awaiting-controlled-change-approval',
    predecessor: before, candidate: after, domains, frameworkChanged: !before.framework || !after.framework ? null : before.framework !== after.framework,
    requiredDecisions: ['Applicability, risk and evidence reuse or rerun', 'Reconsent, retraining, sponsor notification and affected studies',
      'Retained original, signature and recipient-copy retrieval after upgrade', 'Witnessed rollback, recovery and measured RTO/RPO',
      'Independent QA disposition, authorized release owner and effective date']};
}
