import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { defaultPlatformRoot, defaultWorkspaceRoot, resolveLibreclinicaApiRoot } from '../collectors/workspace-paths';
import { setEvidenceMarking } from '../runners/evidence-capture';
import { createPackage, sealPackage, verifyPackage, APPROVAL_RECORDED_IN, MANIFEST_FILE, SYNTHETIC_ROOT_MARKER } from '../runners/evidence-package';
import { temporaryCheckout, temporaryDirectory } from './generated-documents';

const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
const cc = path.join(defaultPlatformRoot(), 'CommandCenter');
const fromEdc = createRequire(path.join(edc, 'package.json'));
const fromCc = createRequire(path.join(cc, 'package.json'));
const { parseStringPromise } = fromEdc('xml2js');
const { validatePlatformControlContract } = fromCc('./server/platform-control-contracts');
const { rawBytesHashRef } = fromCc('./server/platform-hash-signing');
const { createDevelopmentSigningVerifier } = fromCc('./server/development-signing-trust');

// Independent expectations for the native XML's subject, repeat keys, item
// identifiers and values. A corrected sponsor opinion preserves its investigator.
async function checkInventory(bytes: Buffer, followUp: boolean) {
  const { ODM } = await parseStringPromise(bytes);
  const answers: string[][] = [];
  for (const clinical of ODM.ClinicalData)
    for (const subject of clinical.SubjectData)
      for (const event of subject.StudyEventData)
        for (const form of event.FormData)
          for (const group of form.ItemGroupData)
            for (const item of group.ItemData)
              answers.push([clinical.$.StudyOID, subject.$.SubjectKey, event.$.StudyEventOID, event.$.StudyEventRepeatKey,
                form.$.FormOID, form.$.FormRepeatKey, group.$.ItemGroupOID, group.$.ItemGroupRepeatKey, item.$.ItemOID, item.$.Value]);
  const expected = [
    ['1', 'I_REPORT', 'Event A & follow-up'], ['1', 'I_INVESTIGATOR', 'related'], ['1', 'I_SPONSOR', followUp ? 'possibly related' : 'pending'],
    ['2', 'I_REPORT', 'Event B'], ['2', 'I_INVESTIGATOR', 'unrelated'], ['2', 'I_SPONSOR', 'unlikely'],
  ].map(([eventRepeat, item, value]) => ['S_PV', 'SS_PV_01', 'SE_SAFETY', eventRepeat, 'F_PV_V1', '1', 'IG_REVIEW', '1', item, value]);
  assert.deepEqual(answers.sort(), expected.sort(), 'native ODM safety inventory differs');
  return { fileId: ODM.$.FileOID, answers: answers.length };
}

async function startGateway(t: TestContext, trustStore: string) {
  const interpreter = process.env.CC_P2_FIXTURE_PYTHON || path.join(defaultPlatformRoot(), 'OpenSourceBuilder', 'api', '.venv',
    ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  assert.ok(fs.existsSync(interpreter), 'set CC_P2_FIXTURE_PYTHON to the local signing fixture interpreter');
  const gateway = spawn(process.execPath, ['scripts/platform-verification/development-signing-gateway.js'], { cwd: cc, windowsHide: true,
    env: { ...process.env, NODE_ENV: 'test', CC_P2_FIXTURE_PYTHON: interpreter, CC_P2_SIGNING_GATEWAY_HOST: '127.0.0.1',
      CC_P2_SIGNING_GATEWAY_PORT: '0', CC_P2_SIGNING_TRUST_STORE: trustStore }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { gateway.kill(); });
  let diagnosis = '';
  gateway.stderr.on('data', data => { diagnosis = (diagnosis + data).slice(-4000); });
  const lines = createInterface({ input: gateway.stdout });
  const announcement = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Development signing gateway startup timed out')), 10000);
    lines.once('line', line => { clearTimeout(timeout); resolve(line); });
    gateway.once('error', error => { clearTimeout(timeout); reject(error); });
    gateway.once('exit', () => { clearTimeout(timeout); reject(new Error('Development signing gateway exited: ' + diagnosis)); });
  });
  const ready = JSON.parse(announcement);
  assert.equal(ready.productionEligible, false);
  assert.ok(Number.isInteger(ready.port) && ready.port > 0, 'signing gateway must announce its bound TCP port');
  return async (receipt: object) => {
    const response = await fetch('http://127.0.0.1:' + ready.port + '/v1/sign-command-receipt', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-platform-producer-service': 'edc.receipt' },
      body: JSON.stringify({ producerService: 'edc.receipt', signingPurpose: 'command-receipt', receipt }), signal: AbortSignal.timeout(30000) });
    assert.equal(response.status, 200, diagnosis);
    const result = await response.json() as { signedReceiptEnvelope: any; productionEligible: boolean };
    assert.equal(result.productionEligible, false);
    return result.signedReceiptEnvelope;
  };
}

test('native initial and follow-up ODM retain exact bytes, case inventory and separate opinions through independent receipt verification', async t => {
  const root = temporaryDirectory(t, 'accura-pv-odm-');
  fs.writeFileSync(path.join(root, SYNTHETIC_ROOT_MARKER), 'Synthetic PV exchange contract test');
  t.after(() => setEvidenceMarking(undefined));
  const pkg = createPackage({ retainRoot: path.join(root, 'runs', 'validation-packages'), executed: true, version: 'pv-exchange-v1',
    syntheticBasis: ['synthetic-qualification'], frameworkCheckout: temporaryCheckout(t, 'accura-pv-framework-') });
  const native = path.join(pkg.dir, 'native');
  fs.mkdirSync(native);
  execFileSync(process.execPath, ['--require', fromEdc.resolve('ts-node/register/transpile-only'),
    path.join(__dirname, 'fixtures', 'pv-odm-export.cjs'), native], {
    cwd: edc, env: { ...process.env, NODE_ENV: 'test', TS_NODE_PROJECT: path.join(edc, 'tsconfig.json') }, windowsHide: true, timeout: 30000 });
  const original = fs.readFileSync(path.join(native, 'initial.xml'));
  const followUp = fs.readFileSync(path.join(native, 'follow-up.xml'));
  const initialInventory = await checkInventory(original, false);
  const followUpInventory = await checkInventory(followUp, true);
  assert.ok(initialInventory.fileId && followUpInventory.fileId);
  assert.notEqual(initialInventory.fileId, followUpInventory.fileId);
  const sealed = sealPackage(pkg);
  const manifestBytes = fs.readFileSync(sealed.manifestPath);
  const checked = verifyPackage(pkg.dir);
  assert.ok(checked.ok && checked.manifest, checked.problems.join('\n'));
  const manifest = checked.manifest;
  assert.deepEqual(manifest.approval, { state: 'unapproved', recordedIn: APPROVAL_RECORDED_IN });
  for (const [filename, bytes] of [['initial.xml', original], ['follow-up.xml', followUp]] as const) {
    assert.deepEqual(manifest.files.find(file => file.path === 'native/' + filename),
      { path: 'native/' + filename, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  assert.equal(manifest.contract, 'validation-evidence-package/1');
  // The receipt's HashRef represents the native major version in its required SemVer form.
  const manifestRef = (bytes: Buffer) => rawBytesHashRef(bytes, { mediaType: 'application/json', schemaVersion: 'validation-evidence-package@1.0.0' });
  const time = new Date().toISOString();
  const receipt = validatePlatformControlContract('ReceiptEnvelopeV1', {
    contractVersion: 'ReceiptEnvelopeV1@1.0.0', receiptId: randomUUID(), revision: 1, supersedesReceiptId: null, commandId: randomUUID(),
    workflowId: randomUUID(), workflowStepId: randomUUID(), correlationId: randomUUID(), tenantId: randomUUID(), platformStudyId: randomUUID(),
    targetSystem: 'edc', status: 'succeeded', replay: false, startedAt: time, completedAt: time,
    actor: { type: 'service', id: 'synthetic-exchange-review' }, consumedArtifacts: [], producedArtifacts: [],
    targetIdentity: pkg.packageId, targetVersion: pkg.version, targetStateHash: manifestRef(manifestBytes),
    conservationCounts: { odmSnapshots: 2, observations: initialInventory.answers + followUpInventory.answers }, blockers: [], warnings: [], error: null });
  const trustStorePath = path.join(root, 'gateway-public-trust.json');
  const publish = await startGateway(t, trustStorePath);
  const envelope = await publish(receipt);
  const verify = createDevelopmentSigningVerifier({ trustStorePath, kind: 'command', environment: 'test' });
  const verified = await verify(receipt, envelope);
  assert.equal(verified.verified, true);
  assert.ok(verified.trustedTime);

  function verifyDelivery(dir: string) {
    const delivery = verifyPackage(dir);
    assert.ok(delivery.ok && delivery.manifest, delivery.problems.join('\n'));
    assert.equal(delivery.manifest.packageId, receipt.targetIdentity, 'signed package identity differs');
    assert.equal(delivery.manifest.version, receipt.targetVersion);
    assert.equal('sha256:' + delivery.manifestSha256, receipt.targetStateHash.value, 'signed manifest bytes differ');
  }
  verifyDelivery(pkg.dir);
  await assert.rejects(() => verify({ ...receipt, targetIdentity: randomUUID() }, envelope), { code: 'SIGNED_PAYLOAD_HASH_MISMATCH' });
  const unknownAuthority = path.join(root, 'independent-empty-registry.json');
  fs.writeFileSync(unknownAuthority, '[]');
  const verifyUnknown = createDevelopmentSigningVerifier({ trustStorePath: unknownAuthority, kind: 'command', environment: 'test' });
  await assert.rejects(() => verifyUnknown(receipt, envelope), /KEY_UNREGISTERED/);
  const broken = structuredClone(envelope);
  const sig = broken.detachedJws.signatureBase64Url;
  broken.detachedJws.signatureBase64Url = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
  await assert.rejects(() => verify(receipt, broken), { code: 'JWS_SIGNATURE_INVALID' });
  await assert.rejects(() => verify(receipt, null), /KEY_REQUIRED/);

  const delivery = path.join(root, 'received-copy');
  fs.cpSync(pkg.dir, delivery, { recursive: true });
  const initialPath = path.join(delivery, 'native', 'initial.xml');
  fs.chmodSync(initialPath, 0o600);
  const changedId = Buffer.from(original.toString('utf8').replace('SubjectKey="SS_PV_01"', 'SubjectKey="SS_PV_02"'));
  await assert.rejects(() => checkInventory(changedId, false), /native ODM safety inventory differs/);
  const missingOpinion = Buffer.from(original.toString('utf8').replace('<ItemData ItemOID="I_SPONSOR" Value="pending"/>', ''));
  await assert.rejects(() => checkInventory(missingOpinion, false), /native ODM safety inventory differs/);
  fs.writeFileSync(initialPath, changedId);
  assert.throws(() => verifyDelivery(delivery), /initial\.xml does not match its SHA-256/);
  fs.unlinkSync(initialPath);
  assert.throws(() => verifyDelivery(delivery), /initial\.xml is missing/);
  fs.writeFileSync(initialPath, original);
  fs.writeFileSync(path.join(delivery, 'extra.xml'), followUp);
  assert.throws(() => verifyDelivery(delivery), /extra\.xml is not listed/);
  fs.unlinkSync(path.join(delivery, 'extra.xml'));
  const copiedManifest = path.join(delivery, MANIFEST_FILE);
  fs.chmodSync(copiedManifest, 0o600);
  fs.appendFileSync(copiedManifest, '\n');
  assert.ok(verifyPackage(delivery).ok, 'inventory is unchanged by manifest JSON whitespace');
  assert.throws(() => verifyDelivery(delivery), /signed manifest bytes differ/);
  verifyDelivery(pkg.dir);
});
