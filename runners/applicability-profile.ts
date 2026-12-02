import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isRecord, strictObject } from './evidence-capture';
import { SHA256_HEX } from './release-identity';

/**
 * The product applicability profile of an offered configuration (PLAN-26 register, "Program-specific dossier
 * material", W-1 and O-7). The core EDC supplier scope neither claims nor is judged on a program capability. A
 * selected program requires each of its required capabilities with real evidence; an optional capability of a
 * selected program is explicitly offered (then it requires its real evidence too) or excluded by a controlled
 * exclusion original that QA approves before execution. A capability that is not offered is reported as not
 * offered, never as passed, and an exclusion here is only its digest: the framework never approves one.
 * Owner: this framework. Producer: the product owner and validation lead, by hand, before the run. Consumers: the
 * estate suite (tests/cross-repo.contract.test.ts, VALIDATION_APPLICABILITY_PROFILE), the CLI (--applicability-profile,
 * retained as inputs/applicability-profile.json in the sealed qualification manifest) and the recipient editions
 * (runners/client-validation.ts).
 */

export const PROGRAM_SCOPES = ['edc', 'edc-ta3', 'edc-pilot', 'edc-ta3-pilot'] as const;
export type ProgramScope = typeof PROGRAM_SCOPES[number];
export type Program = 'ta3' | 'pilot';
export const PROGRAM_SCOPE_LABELS: Record<ProgramScope, string> = {
  edc: 'EDC only', 'edc-ta3': 'EDC and TA3', 'edc-pilot': 'EDC and pilot', 'edc-ta3-pilot': 'EDC, TA3 and pilot',
};
export const isProgramScope = (value: unknown): value is ProgramScope => PROGRAM_SCOPES.some(scope => scope === value);
/** The programs a scope adds to the core EDC. */
export const scopePrograms = (scope: ProgramScope): Program[] => scope.split('-').slice(1) as Program[];
export const scopeIncludes = (scope: ProgramScope, program: Program): boolean => scopePrograms(scope).includes(program);

export interface ProgramCapability {
  id: string;
  program: Program;
  /** The register finding whose closure the capability's evidence decides. */
  finding: string;
  /** required: a selected program always needs it. optional: a selected program states it offered or excluded. */
  offering: 'required' | 'optional';
  title: string;
  /** The real evidence an offered capability needs; never a placeholder. */
  evidence: string;
}

export const PROGRAM_CAPABILITIES = [
  {
    id: 'ta3-inspection-inventory', program: 'ta3', finding: 'W-1', offering: 'required',
    title: 'TA3 inventory of the native inspection copy',
    evidence: 'The native INSPECTION_STORES declare the 39 core tables of config/ta3-inspection-coverage.ts with ta3: true, in order, '
      + 'the two segmented-only tables marked, each scoped to its owning study and sites, and OQ-241 and OQ-242 pass on the release.',
  },
  {
    id: 'ta3-deviation-reconstruction', program: 'ta3', finding: 'O-7', offering: 'optional',
    title: 'Archived deviation detection reconstruction (PQT-001 to PQT-006)',
    evidence: 'The CommandCenter scorer and reconstruction entry exist, and an actual archived deviation detection run reconstructs '
      + 'through the commissioned reader into retained evidence (BENCHMARK-RECONSTRUCTION and PQT-001 passed).',
  },
] as const satisfies readonly ProgramCapability[];
export type ProgramCapabilityId = typeof PROGRAM_CAPABILITIES[number]['id'];

export function programCapability(id: ProgramCapabilityId): ProgramCapability {
  const found = PROGRAM_CAPABILITIES.find(capability => capability.id === id);
  if (!found) throw new Error(`Unknown program capability ${JSON.stringify(id)}.`);
  return found;
}

/** The eTMF policy requirement under which QA approves the exclusion original of one optional capability. */
export const capabilityExclusionRequirement = (id: ProgramCapabilityId) => `validation-capability-exclusion-${id}`;

export const APPLICABILITY_PROFILE_CONTRACT = 'validation-applicability-profile/1';
export const APPLICABILITY_PROFILE_REQUIRED = ['contract', 'programScope', 'optionalCapabilities'] as const;
const PROFILE_BYTE_LIMIT = 64 * 1024;

export type CapabilityDisposition = { disposition: 'offered' } | { disposition: 'excluded'; exclusionRecordSha256: string };
export interface ApplicabilityProfile {
  contract: typeof APPLICABILITY_PROFILE_CONTRACT;
  programScope: ProgramScope;
  /** Exactly the optional capabilities of the selected programs, each offered or excluded. */
  optionalCapabilities: Partial<Record<ProgramCapabilityId, CapabilityDisposition>>;
}

function check(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }

/** The optional capabilities a scope must dispose of explicitly. */
export const optionalCapabilitiesOf = (scope: ProgramScope): ProgramCapabilityId[] =>
  PROGRAM_CAPABILITIES.filter(capability => capability.offering === 'optional' && scopeIncludes(scope, capability.program)).map(capability => capability.id);

/** Strict reading of a validation-applicability-profile/1 declaration. */
export function parseApplicabilityProfile(value: unknown, at = 'The applicability profile'): ApplicabilityProfile {
  const profile = strictObject(value, at, APPLICABILITY_PROFILE_REQUIRED);
  check(profile.contract === APPLICABILITY_PROFILE_CONTRACT, `${at} contract must be ${APPLICABILITY_PROFILE_CONTRACT}`);
  check(isProgramScope(profile.programScope), `${at} programScope must be one of ${PROGRAM_SCOPES.join(', ')}`);
  const scope = profile.programScope;
  const expected = optionalCapabilitiesOf(scope);
  check(isRecord(profile.optionalCapabilities), `${at} optionalCapabilities must be an object`);
  const outside = Object.keys(profile.optionalCapabilities).filter(key => !(expected as string[]).includes(key));
  check(!outside.length, `${at} optionalCapabilities names ${outside.join(', ')}, which is not an optional capability of the ${scope} scope`);
  for (const id of expected) {
    const where = `${at} optionalCapabilities.${id}`;
    const entry = profile.optionalCapabilities[id];
    check(isRecord(entry) && (entry.disposition === 'offered' || entry.disposition === 'excluded'),
      `${where} must state the capability offered or excluded explicitly`);
    if (entry.disposition === 'offered') strictObject(entry, where, ['disposition']);
    else {
      strictObject(entry, where, ['disposition', 'exclusionRecordSha256']);
      check(typeof entry.exclusionRecordSha256 === 'string' && SHA256_HEX.test(entry.exclusionRecordSha256),
        `${where}.exclusionRecordSha256 must be the SHA-256 of the controlled exclusion original in lower-case hex`);
    }
  }
  return profile as unknown as ApplicabilityProfile;
}

export interface DeclaredApplicabilityProfile { file: string; sha256: string; profile: ApplicabilityProfile }

/** Reads a declaration file (at most 64 KiB of JSON) and refuses one that breaks the contract. */
export function readApplicabilityProfile(file: string): DeclaredApplicabilityProfile {
  const resolved = path.resolve(file);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  check(stat?.isFile() && stat.size <= PROFILE_BYTE_LIMIT, `The applicability profile ${resolved} is not a file of at most ${PROFILE_BYTE_LIMIT} bytes.`);
  const bytes = fs.readFileSync(resolved);
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString('utf8').replace(/^﻿/, '')); }
  catch { throw new Error(`The applicability profile ${resolved} is not JSON.`); }
  return { file: resolved, sha256: createHash('sha256').update(bytes).digest('hex'),
    profile: parseApplicabilityProfile(parsed, `The applicability profile ${resolved}`) };
}

export type CapabilityApplicability =
  | { state: 'required'; capability: ProgramCapability; basis: 'no-declared-profile' | 'program-selected' | 'offered' }
  | { state: 'not-offered'; capability: ProgramCapability; basis: 'program-not-selected'; programScope: ProgramScope }
  | { state: 'not-offered'; capability: ProgramCapability; basis: 'excluded'; programScope: ProgramScope; exclusionRecordSha256: string };

/** Whether a capability needs real evidence under a profile. Without a declared profile every program capability is
 * evaluated as offered (fail closed), as the recipient editions treat an unscoped selection. */
export function capabilityApplicability(profile: ApplicabilityProfile | undefined, id: ProgramCapabilityId): CapabilityApplicability {
  const capability = programCapability(id);
  if (!profile) return { state: 'required', capability, basis: 'no-declared-profile' };
  const programScope = profile.programScope;
  if (!scopeIncludes(programScope, capability.program)) return { state: 'not-offered', capability, basis: 'program-not-selected', programScope };
  if (capability.offering === 'required') return { state: 'required', capability, basis: 'program-selected' };
  const entry = profile.optionalCapabilities[id];
  if (!entry) throw new Error(`The ${programScope} profile states no disposition of ${id}.`);
  return entry.disposition === 'offered' ? { state: 'required', capability, basis: 'offered' }
    : { state: 'not-offered', capability, basis: 'excluded', programScope, exclusionRecordSha256: entry.exclusionRecordSha256 };
}

/** How a capability that is not offered is reported: named, with its basis, and never as a pass. */
export function notOfferedStatement(applicability: Extract<CapabilityApplicability, { state: 'not-offered' }>): string {
  const { capability } = applicability;
  const why = applicability.basis === 'excluded'
    ? `excluded from the offered ${PROGRAM_SCOPE_LABELS[applicability.programScope]} configuration by the exclusion original SHA-256 `
      + `${applicability.exclusionRecordSha256}, which stands only with QA's independent approval of that original under `
      + `${capabilityExclusionRequirement(capability.id as ProgramCapabilityId)} before execution`
    : `the declared ${PROGRAM_SCOPE_LABELS[applicability.programScope]} scope does not offer the ${capability.program.toUpperCase()} program`;
  return `${capability.finding} ${capability.title} is not offered: ${why}. This is not a pass and supports no coverage or performance claim.`;
}
