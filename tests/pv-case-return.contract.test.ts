import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultPlatformRoot, defaultWorkspaceRoot, resolveLibreclinicaApiRoot } from '../collectors/workspace-paths';

test('native EDC grants and case returns reach the registered CSL receiver and its authorized PV review queue', () => {
  const edc = resolveLibreclinicaApiRoot(defaultWorkspaceRoot());
  const csl = path.join(defaultPlatformRoot(), 'ClinicalSemanticLayer');
  const fromCsl = createRequire(path.join(csl, 'package.json'));
  const output = execFileSync(process.execPath, [
    '--import', pathToFileURL(fromCsl.resolve('tsx')).href,
    path.join(__dirname, 'fixtures', 'pv-case-return.mts'), edc, csl,
  ], { cwd: csl, env: { ...process.env, NODE_ENV: 'test', TSX_TSCONFIG_PATH: path.join(csl, 'tsconfig.json') },
    encoding: 'utf8', timeout: 90000 });
  const receipt = output.split(/\r?\n/).find(line => line.startsWith('SYNTHETIC_PV_RESULT '));
  assert.ok(receipt, 'The paired source and receiver must complete the grant, correction and revocation rehearsal.');
  assert.deepEqual(JSON.parse(receipt.slice('SYNTHETIC_PV_RESULT '.length)), {
    grantCount: 3, queue: 'Regional PV operations', transmission: 'none', original: 'rev:2', followup: 'rev:3',
    retainedClinicalRecord: true, deniedAfterRevocation: true, feed: 'native', grantIssuer: 'native',
  });
});
