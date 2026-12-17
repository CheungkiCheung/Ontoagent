import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Ontology } from '../domain/ontology.ts'
import type { SourceSnapshot } from '../domain/source.ts'
import {
  diffSchema,
  ontologySchemaIssues,
  schemaFingerprint,
  schemaShape,
} from '../engine/schema-drift.ts'
import type {
  SchemaCertification,
  SchemaCertificationFile,
  SchemaCertificationMethod,
  SchemaHealth,
} from './types.ts'

export const SCHEMA_CERTIFICATION_FILE = 'schema-certification.json'

function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temporary, file)
}

export function schemaCertificationPath(workspaceDir: string): string {
  return join(workspaceDir, SCHEMA_CERTIFICATION_FILE)
}

export function readSchemaCertification(workspaceDir: string): SchemaCertificationFile | null {
  const file = schemaCertificationPath(workspaceDir)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as SchemaCertificationFile
    if (
      parsed?.version === 1 &&
      typeof parsed.certification?.fingerprint === 'string' &&
      typeof parsed.certification?.certifiedAt === 'string' &&
      Array.isArray(parsed.baseline?.tables)
    ) {
      return parsed
    }
  } catch {
    // A corrupt certification must not be trusted; the caller will re-establish
    // an explicit initial certification from the current source.
  }
  console.warn(`Ignored an unreadable schema certification at ${file}.`)
  return null
}

export function writeSchemaCertification(
  workspaceDir: string,
  value: SchemaCertificationFile,
): void {
  writeJsonAtomic(schemaCertificationPath(workspaceDir), value)
}

export function createSchemaCertification(
  snapshot: SourceSnapshot,
  ontologyVersion: string | null,
  method: SchemaCertificationMethod,
  options: {
    certifiedAt?: string
    note?: string
    previousFingerprint?: string
  } = {},
): SchemaCertificationFile {
  const certification: SchemaCertification = {
    fingerprint: schemaFingerprint(snapshot),
    certifiedAt: options.certifiedAt ?? new Date().toISOString(),
    ontologyVersion,
    method,
    ...(options.note ? { note: options.note } : {}),
    ...(options.previousFingerprint ? { previousFingerprint: options.previousFingerprint } : {}),
  }
  return { version: 1, certification, baseline: schemaShape(snapshot) }
}

export function buildSchemaHealth(
  certification: SchemaCertificationFile,
  snapshot: SourceSnapshot,
  ontology?: Ontology,
): SchemaHealth {
  const currentShape = schemaShape(snapshot)
  const currentFingerprint = schemaFingerprint(snapshot)
  const drift = diffSchema(certification.baseline, currentShape)
  const compatibilityIssues = ontology ? ontologySchemaIssues(ontology, currentShape) : []
  return {
    status: certification.certification.fingerprint === currentFingerprint ? 'certified' : 'drifted',
    currentFingerprint,
    certifiedFingerprint: certification.certification.fingerprint,
    certifiedAt: certification.certification.certifiedAt,
    certifiedOntologyVersion: certification.certification.ontologyVersion,
    ...drift,
    compatibilityIssues,
    recertifiable: compatibilityIssues.length === 0,
  }
}
