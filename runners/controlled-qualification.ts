import { createHash } from 'node:crypto';
import { SHA256_HEX, strictObject } from './evidence-capture';
import { observedComponentTuple, type ReleaseIdentity } from './release-identity';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = (v: unknown): v is string => typeof v === 'string' && SHA256_HEX.test(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[\w.@-]{1,128}$/.test(v);
const instant = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const inputs = ['projectId', 'releaseIdentityHash', 'approvedPlanSha256', 'configurationSha256', 'markerSha256', 'beginAt', 'expiresAt', 'targetOrigin',
  'environmentId', 'executor', 'operatorUser', 'operatorPrincipalId', 'categories', 'ta3PlanSha256', 'oqSuites'];
export const MARKER_PATH = '/.well-known/validation-qualification-environment';
function requireControl(fact: unknown, message: string): asserts fact { if (!fact) throw new Error(message); }
export function parseControlledRun(raw: unknown, at: string) {
  const v = strictObject(raw, at, ['contract', ...inputs]);
  requireControl(v.contract === 'controlled-qualification/1' && typeof v.projectId === 'string' && uuid.test(v.projectId)
    && hash(v.releaseIdentityHash) && hash(v.approvedPlanSha256) && hash(v.configurationSha256) && hash(v.markerSha256)
    && id(v.environmentId) && id(v.operatorUser) && id(v.operatorPrincipalId) && typeof v.executor === 'string' && v.executor.trim() === v.executor && v.executor.length > 0 && v.executor.length <= 128
    && instant(v.beginAt) && instant(v.expiresAt) && v.beginAt < v.expiresAt && typeof v.targetOrigin === 'string'
    && Array.isArray(v.categories) && v.categories.length > 0 && v.categories.every(c => ['iq', 'oq', 'pq', 'security', 'dr', 'performance'].includes(c))
    && new Set(v.categories).size === v.categories.length && (v.ta3PlanSha256 === null || hash(v.ta3PlanSha256))
    && Array.isArray(v.oqSuites) && v.oqSuites.every(n => Number.isInteger(n) && n >= 1 && n <= 18) && new Set(v.oqSuites).size === v.oqSuites.length,
    at + ': invalid controlled qualification authorization.');
  const url = new URL(v.targetOrigin);
  requireControl(url.protocol === 'https:' && url.origin === v.targetOrigin, 'An exact HTTPS validation origin is required.');
  return {    
...v, projectId: v.projectId, releaseIdentityHash: v.releaseIdentityHash, approvedPlanSha256: v.approvedPlanSha256, configurationSha256: v.configurationSha256,
    markerSha256: v.markerSha256, beginAt: v.beginAt, expiresAt: v.expiresAt, targetOrigin: v.targetOrigin, environmentId: v.environmentId, executor: v.executor,
    operatorUser: v.operatorUser, operatorPrincipalId: v.operatorPrincipalId, categories: v.categories as string[], ta3PlanSha256: v.ta3PlanSha256, oqSuites: v.oqSuites as number[]  
};
}
export interface QualificationAuthority {
  approve(project: string, authorizationHash: string, planHash: string, createdAt: string, operator: string): Promise<{ decisionId: string; planDecisionId: string }>;
  readMarker(origin: string): Promise<Buffer>;
}
export function httpsMarker(get: typeof fetch = fetch): QualificationAuthority['readMarker'] {
  return async origin => {
    const response = await get(new URL(MARKER_PATH, origin), { redirect: 'error', signal: AbortSignal.timeout(10000) });
    requireControl(response.ok && Number(response.headers.get('content-length') ?? 0) <= 8192, 'Dedicated environment marker unavailable.');
    requireControl(response.body, 'Dedicated environment marker is empty.');
    const reader = response.body.getReader(), chunks: Buffer[] = [];
    let count = 0;
    try {
      for (; ;) {
        const item = await reader.read();
        if (item.done) break;
        count += item.value.length;
        requireControl(count <= 8192, 'Dedicated environment marker has invalid size.');
        chunks.push(Buffer.from(item.value));
      }
    } finally { await reader.cancel(); }
    requireControl(count > 0, 'Dedicated environment marker is empty.');
    return Buffer.concat(chunks);
  };
}
export interface ControlledRunContext {
  release: ReleaseIdentity; target: string; createdAt: string; executor: string; operator: string; project: string; planHash: string;
  configHash: string; categories: string[]; ta3PlanHash: string | null; oqSuites: number[]; now: Date;
}
export async function admitControlledRun(bytes: Buffer, context: ControlledRunContext, authority: QualificationAuthority) {
  const a = parseControlledRun(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')), 'Controlled run');
  const now = context.now.toISOString();
  requireControl(a.targetOrigin === context.target && context.release.target?.url === context.target + '/health'
    && context.release.target.observedAt>=context.createdAt && context.release.target.observedAt<=now && a.releaseIdentityHash === context.release.identityHash && observedComponentTuple(context.release) === 'matched'
    && context.release.framework.dirty === false && Boolean(context.release.framework.commit)
    && a.projectId === context.project && a.approvedPlanSha256 === context.planHash && a.configurationSha256 === context.configHash
    && a.executor === context.executor && a.operatorUser === context.operator && a.beginAt <= context.createdAt && context.createdAt <= now && now < a.expiresAt
    && a.ta3PlanSha256 === context.ta3PlanHash && a.categories.slice().sort().join(',') === context.categories.slice().sort().join(',')
    && a.oqSuites.slice().sort().join(',') === context.oqSuites.slice().sort().join(','), 'Controlled run target, scope, operator, inputs or authorization window do not match.');
  const authorizationHash = digest(bytes);
  const approvals = await authority.approve(a.projectId, authorizationHash, a.approvedPlanSha256, context.createdAt, a.operatorPrincipalId);
  const markerBytes = await authority.readMarker(a.targetOrigin);
  requireControl(digest(markerBytes) === a.markerSha256, 'Dedicated environment marker changed.');
  let parsed:unknown;
  try { parsed=JSON.parse(markerBytes.toString('utf8')); } catch { throw new Error('Dedicated environment marker is invalid JSON.'); }
  const marker = strictObject(parsed, 'Environment marker', ['contract', 'origin', 'environmentId', 'releaseIdentityHash', 'configurationSha256', 'environment', 'dataClass', 'ownedStudyScope', 'permittedOperator', 'cleanupRequired', 'expiresAt']);
  requireControl(marker.contract === 'qualification-environment/1' && marker.environment === 'isolated-production-equivalent' && marker.dataClass === 'owned-synthetic'
    && marker.configurationSha256 === a.configurationSha256 && marker.ownedStudyScope === 'dedicated-tenant' && marker.origin === a.targetOrigin && marker.environmentId === a.environmentId && marker.releaseIdentityHash === a.releaseIdentityHash
    && marker.permittedOperator === a.operatorUser && marker.cleanupRequired === true && instant(marker.expiresAt) && now < marker.expiresAt,
    'Target does not affirm the approved isolated environment, synthetic scope, operator and cleanup.');
  return {markerBytes,receipt:{
    contract:'controlled-qualification-admission/1',purpose:'release-qualification',dataClass:'owned-synthetic',authorizedAt:now,projectId:a.projectId,
    targetOrigin:context.target,environmentId:a.environmentId,operatorUser:context.operator,executor:context.executor,categories:context.categories,oqSuites:context.oqSuites,
    eligibleUntil:marker.expiresAt<a.expiresAt?marker.expiresAt:a.expiresAt,authorizationHash,markerSha256:a.markerSha256,releaseIdentityHash:a.releaseIdentityHash,
    configurationSha256:a.configurationSha256,...approvals
  }};
}
