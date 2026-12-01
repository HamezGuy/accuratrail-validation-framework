import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { E6_R3_REFERENCES, REGULATORY_SCOPE, e6r3 } from '../config/regulatory-scope';
import { FEATURE_RISKS } from '../config/risk-ratings';
import { PILOT_REQUIREMENTS, TA3_REQUIREMENTS, ta3RequirementCases } from '../config/ta3-requirements';
import { TA3_OQ_CASES } from '../config/ta3-oq-cases';
import { saveEvidence, type EvidenceResult } from '../runners/evidence-capture';
import { runnerCaseCheck } from '../generators/helpers/evidence-linker';
import { E6_R3_MAPPINGS, TA3_USE_MAPPINGS } from '../generators/helpers/compliance-mapping';
import { generate as generateApplicability } from '../generators/01-applicability-assessment';
import { generate as generateUrs } from '../generators/03-user-requirements-spec';
import { generate as generateFrs } from '../generators/04-functional-requirements-spec';
import { generate as generateRiskAssessment } from '../generators/05-risk-assessment';
import { generate as generateTraceability } from '../generators/06-traceability-matrix';
import { generate as generateSummary } from '../generators/12-validation-summary';
import { generate as generateRegulatoryMap } from '../generators/18-regulatory-requirements-map';
import { generate as generateCsa } from '../generators/19-csa-feature-assurance';
import { generateAllDocuments, temporaryDirectory } from './generated-documents';

/** The TA3 requirements, records and mappings of TA3 plan item VAL-1 (spec P20 3.6). */

const ids = (prefix: string, first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => `${prefix}-${String(first + index).padStart(3, '0')}`);
// An en or em dash, written as escapes so that this file holds neither.
const DASH = /[\u2013\u2014]/;
const RISK_RANK = { Low: 0, Medium: 1, High: 2, Critical: 3 } as const;

function generated(directory: string, file: string): string {
  return fs.readFileSync(path.join(directory, file), 'utf8');
}

/** The cells of every table row whose first cell starts with the prefix. */
function rows(content: string, prefix: string): string[][] {
  return content.split('\n').filter(line => line.startsWith(`| ${prefix}`)).map(line => line.slice(2, -2).split(' | '));
}

/** One `## <id>:` section of a generated document. */
function sectionOf(content: string, id: string): string {
  const start = content.indexOf(`\n## ${id}:`);
  assert.ok(start >= 0, `${id} section`);
  const end = content.indexOf('\n## ', start + 1);
  return content.slice(start, end < 0 ? undefined : end);
}

/** A synthetic TA3 OQ record: executed (passing unless overridden) or, with notExecuted, recorded not executed. */
function record(testCaseId: string, overrides: Partial<EvidenceResult> = {}): EvidenceResult {
  return {
    testCaseId, timestamp: '2026-10-24T00:00:00.000Z', endpoint: 'http://127.0.0.1:3100/api/synthetic', method: 'GET',
    responseStatus: 200, responseBody: { synthetic: true }, passed: true, notes: 'Synthetic TA3 evidence', ...overrides,
  };
}
const notExecuted = (testCaseId: string) => record(testCaseId, {
  endpoint: 'N/A', method: 'CONTRACT', responseStatus: 0, responseBody: null, passed: false, outcomeCode: 'NO_TA3_PLAN',
  notes: 'Synthetic: no ta3-oq-plan/1 was given; no request was made.',
});

test('the regulated records run from REC-001 to REC-028 without a gap, the TA3 records kept for 15 years', () => {
  const records = REGULATORY_SCOPE.regulatedRecords;
  assert.deepEqual(records.map(record => record.id), ids('REC', 1, 28));
  const ta3 = records.slice(15);
  for (const record of ta3) {
    assert.equal(record.regulated, true, record.id);
    assert.equal(record.retentionYears, 15, record.id);
    assert.ok(record.name.trim() && record.description.trim(), record.id);
    assert.doesNotMatch(`${record.name} ${record.description}`, DASH, record.id);
  }
  assert.deepEqual(Object.fromEntries(ta3.map(record => [record.id, record.dataClassification])), {
    'REC-016': 'clinical', 'REC-017': 'clinical', 'REC-018': 'clinical', 'REC-019': 'clinical', 'REC-020': 'clinical',
    'REC-021': 'clinical', 'REC-022': 'administrative', 'REC-023': 'administrative', 'REC-024': 'ePHI', 'REC-025': 'ePHI',
    'REC-026': 'clinical', 'REC-027': 'ePHI', 'REC-028': 'system',
  });
  // O-2 has landed, so the escalation record names its tables, not a placeholder.
  assert.match(records.find(record => record.id === 'REC-021')!.description, /acc_deviation_escalation_policy_event/);
});

test('URS-081 to URS-101 each have one functional requirement, FRS-087 to FRS-107', () => {
  assert.deepEqual(TA3_REQUIREMENTS.map(requirement => requirement.id), ids('URS', 81, 101));
  assert.deepEqual(TA3_REQUIREMENTS.map(requirement => requirement.frs.id), ids('FRS', 87, 107));
  for (const requirement of TA3_REQUIREMENTS) {
    assert.match(requirement.description, / SHALL /, requirement.id);
    assert.ok(requirement.title && requirement.acceptance && requirement.rationale && requirement.context, requirement.id);
    assert.ok(requirement.frs.requirement.trim() && requirement.frs.implementation.trim(), requirement.frs.id);
    assert.match(requirement.part11Ref, /^11\.\d+(\([a-z]\))?(, 11\.\d+(\([a-z]\))?)*$/, requirement.id);
    assert.ok(requirement.e6r3.length > 0 && requirement.e6r3.every(key => key in E6_R3_REFERENCES), requirement.id);
  }
  // No en or em dash in any text the documents print from the data.
  assert.doesNotMatch(JSON.stringify(TA3_REQUIREMENTS), DASH);
});

test('every case a TA3 requirement cites is a catalogued runner case, and each TA3 OQ case is cited by the requirement its catalog entry names', () => {
  for (const requirement of TA3_REQUIREMENTS) {
    assert.ok(requirement.planned.length > 0, requirement.id);
    for (const item of requirement.planned) {
      assert.ok(item.activity.trim(), requirement.id);
      // A gap always says why no executed case is mapped.
      if (!item.cases.length) assert.ok(item.note?.trim(), `${requirement.id}: ${item.activity}`);
    }
    for (const id of ta3RequirementCases(requirement)) {
      assert.ok(runnerCaseCheck(id).check.length > 40, `${requirement.id} cites ${id}`);
      // A requirement is rated at least as high as any TA3 case it cites.
      const entry = TA3_OQ_CASES.find(candidate => candidate.id === id);
      if (entry) assert.ok(RISK_RANK[requirement.risk] >= RISK_RANK[entry.riskLevel], `${requirement.id} against ${id}`);
    }
  }
  for (const entry of TA3_OQ_CASES) {
    const owner = TA3_REQUIREMENTS.find(requirement => requirement.id === entry.requirement);
    assert.ok(owner, `${entry.id} names ${entry.requirement}`);
    assert.ok(ta3RequirementCases(owner).includes(entry.id), `${entry.requirement} cites ${entry.id}`);
  }
  // The requirements no runner case verifies are stated gaps, never a cited case.
  assert.deepEqual(TA3_REQUIREMENTS.filter(requirement => !ta3RequirementCases(requirement).length).map(requirement => requirement.id),
    ['URS-099', 'URS-100', 'URS-101']);
});

test('the generated URS and FRS carry the TA3 requirements, their ICH E6(R3) references and the cases that verify them', t => {
  const directory = temporaryDirectory(t, 'accura-requirements-');
  generateUrs(directory, directory);
  generateFrs(directory, directory);
  generateApplicability(directory, directory);
  const urs = generated(directory, '03-user-requirements-spec.md');
  const frs = generated(directory, '04-functional-requirements-spec.md');

  assert.match(urs, /^## TA3 Platform Operations$/m);
  // URS-001 to URS-080, the TA3 URS-081 to URS-101 and the lab-to-endpoint pilot URS-102 to URS-126 (LE-7.2).
  assert.match(urs, /\*\*Total Requirements:\*\* 126/);
  assert.match(urs, /^## Lab-to-Endpoint Pilot \(CDISCPILOT01\)$/m);
  const ursRows = rows(urs, 'URS-');
  for (const requirement of [...TA3_REQUIREMENTS, ...PILOT_REQUIREMENTS]) {
    const table = ursRows.find(cells => cells[0] === requirement.id && cells.length === 6);
    assert.ok(table, `${requirement.id} has a requirement row`);
    assert.equal(table[1], requirement.description);
    // The GCP column of the cross-reference matrix names the requirement's own topics.
    const matrix = ursRows.find(cells => cells[0] === requirement.id && cells.length === 5);
    assert.ok(matrix, `${requirement.id} has a cross-reference row`);
    assert.equal(matrix[4], requirement.e6r3.map(key => e6r3(key)).join('; '));
    assert.ok(urs.includes(`**${requirement.id}: ${requirement.title}**`), `${requirement.id} has a detailed description`);
    // Each cited case is printed with what it actually checks.
    for (const id of ta3RequirementCases(requirement)) assert.ok(urs.includes(runnerCaseCheck(id).check), `${requirement.id}: ${id}`);
  }
  assert.ok(urs.includes('Every retained document reads back with its hash after a redeployment: Gap'), 'URS-099 is an open gap');

  assert.ok(frs.includes('## TA3 Platform Operations (FRS-087 to FRS-107)'));
  assert.ok(frs.includes('- [TA3 Platform Operations (FRS-087 to FRS-107)]'), 'the table of contents lists the TA3 section');
  assert.match(frs, /\*\*Total Functional Requirements:\*\* 132/);
  assert.ok(frs.includes('## Lab-to-Endpoint Pilot (FRS-108 to FRS-132)'));
  const ursIds = new Set(ursRows.filter(cells => cells.length === 6).map(cells => cells[0]));
  const frsRows = rows(frs, 'FRS-');
  // Explicit gaps stay visible; every asserted reference must exist.
  for (const [frsId, ursRef] of frsRows) assert.ok(ursRef==='Mapping pending' || ursIds.has(ursRef), `${frsId} cites ${ursRef}`);
  assert.match(frs, /\| FRS-006 \| URS-005 \|/);
  for (const requirement of [...TA3_REQUIREMENTS, ...PILOT_REQUIREMENTS]) {
    const row = frsRows.find(cells => cells[0] === requirement.frs.id);
    assert.ok(row, requirement.frs.id);
    assert.deepEqual(row.slice(1, 4), [requirement.id, requirement.frs.requirement, requirement.frs.implementation]);
    const cases = ta3RequirementCases(requirement);
    assert.equal(row[4], cases.length ? cases.join(', ') : `No runner case; see the planned verification of ${requirement.id}`);
  }

  const applicability = generated(directory, '01-applicability-assessment.md');
  for (const record of REGULATORY_SCOPE.regulatedRecords.slice(15)) assert.ok(applicability.includes(`| ${record.id} | ${record.name} |`), record.id);
  assert.match(applicability, /All 28 record types are regulated electronic records/);
});

test('FEAT-160 to FEAT-169 rate the TA3 features, and their CSA records cite every TA3 OQ case and only catalogued cases', t => {
  const ta3 = FEATURE_RISKS.filter(feature => feature.featureId >= 'FEAT-160');
  assert.deepEqual(ta3.map(feature => feature.featureId), ids('FEAT', 160, 169));
  assert.deepEqual(Object.fromEntries(ta3.map(feature => [feature.featureId, feature.riskLevel])), {
    'FEAT-160': 'Critical', 'FEAT-161': 'Critical', 'FEAT-162': 'High', 'FEAT-163': 'Critical', 'FEAT-164': 'High',
    'FEAT-165': 'High', 'FEAT-166': 'High', 'FEAT-167': 'High', 'FEAT-168': 'Critical', 'FEAT-169': 'High',
  });
  for (const feature of ta3) {
    assert.ok(feature.part11Section, feature.featureId);
    assert.doesNotMatch(`${feature.feature} ${feature.justification}`, DASH, feature.featureId);
  }

  const directory = temporaryDirectory(t, 'accura-csa-ta3-');
  generateCsa(directory, directory);
  const content = generated(directory, '19-csa-feature-assurance.md');
  const cited = new Set<string>();
  for (const feature of ta3) {
    const csa = sectionOf(content, feature.featureId);
    assert.match(csa, /\*\*CSA Classification:\*\* High Process Risk/, feature.featureId);
    // The activity rows: planned activity, mapped case, its actual check, observed description, status.
    for (const cells of rows(csa, '').filter(cells => /^OQ-\d{3}$/.test(cells[1] ?? ''))) {
      assert.ok(cells[2].startsWith(runnerCaseCheck(cells[1]).check), `${feature.featureId} prints the check of ${cells[1]}`);
      cited.add(cells[1]);
    }
  }
  assert.deepEqual([...cited].sort(), TA3_OQ_CASES.map(entry => entry.id), 'the TA3 CSA records cite every TA3 OQ case');
  // Without retained evidence nothing is concluded, and the validation record has no runner case at all.
  assert.ok(sectionOf(content, 'FEAT-160').includes('no conclusion: none of the 7 mapped cases (OQ-206, OQ-207, OQ-208, OQ-211, OQ-212, OQ-213, OQ-214)'));
  assert.match(sectionOf(content, 'FEAT-169'), /No assurance conclusion: no executed runner case is mapped/);
  assert.match(sectionOf(content, 'FEAT-167'), /Open gap \(N-STORE\)/);

  // The risk assessment rates every TA3 feature and names the designed controls of the critical ones, whose
  // residual risk stays pending until their OQ evidence is retained.
  generateRiskAssessment(directory, directory);
  const risk = generated(directory, '05-risk-assessment.md');
  for (const feature of ta3) assert.ok(risk.includes(`| ${feature.featureId} | ${feature.feature} |`), feature.featureId);
  for (const id of ta3.filter(feature => feature.riskLevel === 'Critical').map(feature => feature.featureId)) {
    const start = risk.indexOf(`### ${id}:`);
    const mitigation = risk.slice(start, risk.indexOf('\n### ', start + 4));
    assert.match(mitigation, /\*\*Residual Risk After Controls:\*\* Pending reassessment: requires the retained OQ evidence/, id);
    assert.doesNotMatch(mitigation, /Controls documented in system design/, id);
  }
});

test('the TA3 traceability rows and CSA records read each case\'s retained state: not executed stays Pending, a failure fails', t => {
  const directory = temporaryDirectory(t, 'accura-trace-ta3-');
  saveEvidence(directory, 'oq', TA3_OQ_CASES.map(entry => {
    if (entry.suite === 14 || entry.id === 'OQ-233') return record(entry.id);
    if (entry.id === 'OQ-207') return record(entry.id, { passed: false, outcomeCode: 'ENGINE_DISABLED', notes: 'Synthetic engine refusal' });
    return notExecuted(entry.id);
  }));
  generateTraceability(directory, directory);
  generateCsa(directory, directory);
  const trace = generated(directory, '06-traceability-matrix.md');
  assert.match(trace, /^## TA3 Platform Operations$/m);
  assert.match(trace, /\| TA3 Platform Operations Requirements \| 21 \|/);
  const row = (id: string) => {
    const found = rows(trace, `${id}:`);
    assert.equal(found.length, 1, id);
    return found[0];
  };
  for (const requirement of TA3_REQUIREMENTS) {
    const cells = row(requirement.id);
    assert.equal(cells[0], `${requirement.id}: ${requirement.title}`);
    assert.equal(cells[3], requirement.frs.implementation);
    const cases = ta3RequirementCases(requirement);
    assert.equal(cells[4], cases.length ? cases.join(', ') : 'GAP', requirement.id);
  }
  // Result and Status columns.
  const state = (id: string) => [row(id)[5], row(id)[8]];
  assert.deepEqual(state('URS-084'), ['Runner observations passed', 'Pending']);
  assert.deepEqual(state('URS-081'), ['Fail', 'Non-Compliant']);
  assert.deepEqual(state('URS-096'), ['Partial', 'Pending']);
  // NO_TA3_PLAN is a setup gap: it never reads as a release failure.
  assert.deepEqual(state('URS-088'), ['Not executed', 'Pending']);
  assert.deepEqual(state('URS-100'), ['Pending', 'Pending']);
  assert.match(trace, /TA3 requirements no runner case verifies: URS-099, URS-100, URS-101/);

  const csa = generated(directory, '19-csa-feature-assurance.md');
  assert.match(sectionOf(csa, 'FEAT-160'), /Not acceptable: 1 of 7 mapped checks failed in the retained run \(OQ-207\)/);
  assert.match(sectionOf(csa, 'FEAT-162'), /All 4 mapped checks passed in the retained run/);
  assert.match(sectionOf(csa, 'FEAT-165'), /Did not execute in the retained run/);
  assert.match(sectionOf(csa, 'FEAT-165'), /5 cases did not execute in the retained run \(OQ-227, OQ-228, OQ-229, OQ-230, OQ-231\)/);
});

test('the ICH E6(R3) mapping covers every topic once, and the TA3 cases of each topic are exactly those whose catalog entry cites it', () => {
  assert.deepEqual(E6_R3_MAPPINGS.map(mapping => mapping.key), Object.keys(E6_R3_REFERENCES));
  const ta3Ids = new Set(TA3_OQ_CASES.map(entry => entry.id));
  for (const mapping of E6_R3_MAPPINGS) {
    assert.equal(mapping.section, e6r3(mapping.key));
    assert.equal(mapping.title, E6_R3_REFERENCES[mapping.key].topic);
    assert.ok(mapping.evidenceRef.trim(), mapping.key);
    assert.equal(new Set(mapping.testCaseIds).size, mapping.testCaseIds.length, `${mapping.key} cites each case once`);
    for (const id of mapping.testCaseIds) assert.ok(runnerCaseCheck(id).check, `${mapping.key}: ${id}`);
    assert.deepEqual(mapping.testCaseIds.filter(id => ta3Ids.has(id)),
      TA3_OQ_CASES.filter(entry => entry.e6r3.includes(mapping.key)).map(entry => entry.id), mapping.key);
  }
  // Topics no executed case verifies stay explicit.
  assert.deepEqual(E6_R3_MAPPINGS.filter(mapping => !mapping.testCaseIds.length).map(mapping => mapping.key),
    ['gcp', 'reviewOfData', 'validation', 'training']);
  assert.doesNotMatch(JSON.stringify(E6_R3_MAPPINGS), DASH);
});

test('the TA3 uses are verified by suites 13 to 18, every TA3 case under exactly one use', () => {
  assert.deepEqual(TA3_USE_MAPPINGS.map(mapping => mapping.suite), [13, 14, 15, 16, 17, 18]);
  assert.deepEqual(TA3_USE_MAPPINGS.flatMap(mapping => mapping.testCaseIds), TA3_OQ_CASES.map(entry => entry.id));
  for (const mapping of TA3_USE_MAPPINGS) {
    assert.deepEqual(mapping.testCaseIds, TA3_OQ_CASES.filter(entry => entry.suite === mapping.suite).map(entry => entry.id));
    for (const id of mapping.testCaseIds) assert.ok(runnerCaseCheck(id).check, id);
    assert.match(mapping.section, /^(o\. Protocol deviations|3\. The metrics ledger|w\. Inspection-ready documentation)$/);
  }
  assert.doesNotMatch(JSON.stringify(TA3_USE_MAPPINGS), DASH);
});

test('the validation summary and the regulatory map report the E6(R3) topics and TA3 uses from the retained cases only', t => {
  const directory = temporaryDirectory(t, 'accura-mappings-');
  saveEvidence(directory, 'oq', TA3_OQ_CASES.map(entry => {
    if (entry.suite === 14) return record(entry.id);
    if (entry.id === 'OQ-207') return record(entry.id, { passed: false, outcomeCode: 'ENGINE_DISABLED', notes: 'Synthetic engine refusal' });
    return notExecuted(entry.id);
  }));
  generateSummary(directory, directory);
  generateRegulatoryMap(directory, directory);
  for (const [file, statusColumn] of [['12-validation-summary.md', 'Status'], ['18-regulatory-requirements-map.md', 'Verification']]) {
    const content = generated(directory, file);
    assert.match(content, /ICH E6\(R3\) Verification/, file);
    assert.match(content, /TA3 Use Verification/, file);
    assert.ok(content.includes(`| ICH E6(R3) Reference | Topic | ${statusColumn} | Mapped cases and what they verify |`), file);
    assert.ok(content.includes(`| TA3 Plan Section | TA3 Use | ${statusColumn} | Mapped cases and what they verify |`), file);
    const e6 = (key: keyof typeof E6_R3_REFERENCES) => rows(content, `${e6r3(key)} |`)[0];
    const use = (title: string) => rows(content, '').find(cells => cells[1] === title)!;
    // Suite 14 passed in full; OQ-207 failed; everything else recorded NO_TA3_PLAN.
    assert.match(e6('protocolAndRecords')[2], /^Incomplete .*Release identity missing/, file);
    assert.match(e6('dataCapture')[2], /^FAIL \(OQ-207\)$/, file);
    assert.match(e6('gcp')[2], /^Pending . no executed case verifies this section$/, file);
    assert.match(e6('blinding')[2], /^Pending . mapped cases not executed$/, file);
    // auditTrails: its base-suite cases have no evidence here, OQ-212 recorded not executed.
    assert.match(e6('auditTrails')[2], /^Pending . mapped cases not executed$/, file);
    assert.match(use('The governing protocol version per site and planned visit')[2], /^Incomplete .*Release identity missing/, file);
    assert.match(use('Deviation detection on save and in the sweep')[2], /^FAIL \(OQ-207\)$/, file);
    assert.match(use('Timed escalation under a signed, reviewed policy')[2], /^Pending . mapped cases not executed$/, file);
    assert.match(use('Inspection copies of the TA3 records')[3], /^OQ-239, OQ-240, OQ-241, OQ-242, OQ-243, OQ-244 /, file);
  }
  // The summary lists every document of the package, the platform summary included.
  const summary = generated(directory, '12-validation-summary.md');
  for (const name of ['17a-esignature-certification-letter.md', '18-regulatory-requirements-map.md', '22-platform-validation-summary.md']) {
    assert.ok(summary.includes(`| ${name} |`), name);
  }
  assert.match(summary, /- TA3 platform operations \(suites 13 to 18\)/);
  // The regulatory map names the FDA draft guidance the deviation suites rest on.
  assert.match(generated(directory, '18-regulatory-requirements-map.md'), /\| Protocol Deviations for Clinical Investigations of Drugs, Biological Products, and Devices \(draft\) \| December 2024 \|/);
});

test('empty generated records contain no simulated deviations, disposition, second factor, or fictitious runner ranges', t => {
  const directory = temporaryDirectory(t, 'accura-control-truth-');
  const reports = generateAllDocuments(directory);
  for (const [name,text] of reports) {
    assert.doesNotMatch(text,/\[EXAMPLE\] (?:DEV|CAPA)-|All previously identified SOP gaps have been remediated|Mitigated — MFA|restore procedures verified|RTO < 4 hours/i,name);
  }
  assert.match(reports.get('10-deviation-log.md')!, /No controlled deviations were supplied/);
  assert.match(reports.get('11-capa-records.md')!, /No controlled CAPA records were supplied/);
  assert.doesNotMatch(reports.get('18-regulatory-requirements-map.md')!, /ADM-0[012]\d|SEC-0[23456]\d|DR-010/);
});
