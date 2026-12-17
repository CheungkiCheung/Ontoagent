import { execFileSync } from 'node:child_process'
import type { CandidateRecord, EvalCase, LedgerEntry } from '../domain/evolution.ts'
import type { HoldoutRunRecord } from '../domain/holdout.ts'
import type { OntologyBody } from '../domain/ontology.ts'
import { toOntologyBody } from '../domain/ontology.ts'
import { diffSchema, ontologySchemaIssues, schemaShape } from '../engine/schema-drift.ts'
import { sha256, stableStringify } from '../engine/digest.ts'
import { FileWorkspace } from '../engine/workspace.ts'
import { evalSetHash } from './eval-history.ts'
import { buildSchemaHealth } from './schema-certification.ts'
import type {
  EvalHistoryEntry,
  FailureRecord,
  PlannerInfo,
  PlatformRuntime,
  SchemaCertification,
  SchemaHealth,
} from './types.ts'
import type { SchemaShape } from '../engine/schema-drift.ts'

export const EVIDENCE_BUNDLE_FORMAT = 'ontoagent-evidence-bundle'
export const EVIDENCE_BUNDLE_VERSION = 1

export interface EvidenceOntologyVersion {
  version: string
  createdAt: string
  parent?: string
  reason?: string
  digest: string
  body: OntologyBody
}

export interface EvidenceHoldout {
  configured: boolean
  name?: string
  version?: string
  caseCount?: number
  sha256?: string
  lastRun?: HoldoutRunRecord
}

export interface EvidenceBundle {
  format: typeof EVIDENCE_BUNDLE_FORMAT
  version: typeof EVIDENCE_BUNDLE_VERSION
  generatedAt: string
  code: { commit: string | null; dirty: boolean | null }
  planner: PlannerInfo
  workspace: { id: string; name: string; sourceLabel: string }
  source: {
    certification: SchemaCertification
    certifiedShape: SchemaShape
    currentShape: SchemaShape
    health: SchemaHealth
  }
  ontology: { activeVersion: string | null; versions: EvidenceOntologyVersion[] }
  dev: { cases: EvalCase[]; digest: string }
  holdout: EvidenceHoldout
  candidates: CandidateRecord[]
  failures: FailureRecord[]
  evalHistory: EvalHistoryEntry[]
  ledger: LedgerEntry[]
  integrity: {
    ontologyDigest: string
    devCasesDigest: string
    evalHistoryDigest: string
    ledgerDigest: string
    bundleDigest: string
  }
  limits: { holdoutQuestionsIncluded: false }
}

export interface EvidenceCheck {
  name: string
  ok: boolean
  detail?: string
}

export interface EvidenceVerification {
  ok: boolean
  checks: EvidenceCheck[]
  bundleDigest: string | null
  sourceStatus: 'certified' | 'drifted' | null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function same(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right)
}

function containsForbiddenKey(value: unknown, forbidden: Set<string>): boolean {
  if (Array.isArray(value)) return value.some((item) => containsForbiddenKey(item, forbidden))
  if (!isObject(value)) return false
  for (const [key, child] of Object.entries(value)) {
    if (forbidden.has(key) || containsForbiddenKey(child, forbidden)) return true
  }
  return false
}

export function evidenceDigest(bundle: EvidenceBundle): string {
  const copy = structuredClone(bundle)
  copy.integrity.bundleDigest = ''
  return sha256(stableStringify(copy))
}

function gitInfo(): { commit: string | null; dirty: boolean | null } {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    }).trim().length > 0
    return { commit, dirty }
  } catch {
    return { commit: null, dirty: null }
  }
}

export function buildEvidenceBundle(
  runtime: PlatformRuntime,
  options: { generatedAt?: string } = {},
): EvidenceBundle {
  const snapshot = runtime.ctx.source.snapshot()
  const current = runtime.ctx.ontology.current
  const versions = runtime.ctx.ontology
    .listVersions()
    .map((version) => runtime.ctx.ontology.get(version))
    .filter((ontology): ontology is NonNullable<typeof ontology> => ontology !== undefined)
    .map((ontology): EvidenceOntologyVersion => {
      const body = structuredClone(toOntologyBody(ontology))
      return {
        version: ontology.version,
        createdAt: ontology.createdAt,
        ...(ontology.parent ? { parent: ontology.parent } : {}),
        ...(ontology.reason ? { reason: ontology.reason } : {}),
        digest: sha256(stableStringify(body)),
        body,
      }
    })
  const devCases = structuredClone(runtime.cases)
  const ledger = new FileWorkspace(runtime.ctx.ontology.workspaceDir).readLedger()
  const holdout = runtime.holdout
  const sourceHealth = buildSchemaHealth(runtime.schemaCertification, snapshot, current)

  const bundle: EvidenceBundle = {
    format: EVIDENCE_BUNDLE_FORMAT,
    version: EVIDENCE_BUNDLE_VERSION,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    code: gitInfo(),
    planner: structuredClone(runtime.plannerInfo),
    workspace: {
      id: runtime.id,
      name: runtime.name,
      sourceLabel: runtime.sourceLabel,
    },
    source: {
      certification: structuredClone(runtime.schemaCertification.certification),
      certifiedShape: structuredClone(runtime.schemaCertification.baseline),
      currentShape: schemaShape(snapshot),
      health: structuredClone(sourceHealth),
    },
    ontology: {
      activeVersion: current?.version ?? null,
      versions,
    },
    dev: { cases: devCases, digest: evalSetHash(devCases) },
    holdout: holdout
      ? {
          configured: true,
          name: holdout.set.name,
          version: holdout.set.version,
          caseCount: holdout.set.cases.length,
          sha256: holdout.sha256,
          ...(runtime.lastHoldoutRun ? { lastRun: structuredClone(runtime.lastHoldoutRun) } : {}),
        }
      : { configured: false },
    candidates: structuredClone(runtime.ctx.evolution.list()),
    failures: structuredClone(runtime.failures),
    evalHistory: structuredClone(runtime.evalHistory),
    ledger: structuredClone(ledger),
    integrity: {
      ontologyDigest: '',
      devCasesDigest: '',
      evalHistoryDigest: '',
      ledgerDigest: '',
      bundleDigest: '',
    },
    limits: { holdoutQuestionsIncluded: false },
  }
  bundle.integrity.ontologyDigest = sha256(stableStringify(bundle.ontology.versions))
  bundle.integrity.devCasesDigest = bundle.dev.digest
  bundle.integrity.evalHistoryDigest = sha256(stableStringify(bundle.evalHistory))
  bundle.integrity.ledgerDigest = sha256(stableStringify(bundle.ledger))
  bundle.integrity.bundleDigest = evidenceDigest(bundle)
  return bundle
}

export function verifyEvidenceBundle(value: unknown): EvidenceVerification {
  const checks: EvidenceCheck[] = []
  const add = (name: string, ok: boolean, detail?: string): void => {
    checks.push({ name, ok, ...(detail && !ok ? { detail } : {}) })
  }
  const failed = (detail: string): EvidenceVerification => ({
    ok: false,
    checks: [...checks, { name: '包格式', ok: false, detail }],
    bundleDigest: null,
    sourceStatus: null,
  })

  if (!isObject(value) || value.format !== EVIDENCE_BUNDLE_FORMAT || value.version !== EVIDENCE_BUNDLE_VERSION) {
    return failed('不是 ontoagent-evidence-bundle v1。')
  }
  const bundle = value as unknown as EvidenceBundle
  if (
    !isObject(bundle.ontology) ||
    !Array.isArray(bundle.ontology.versions) ||
    !isObject(bundle.source) ||
    !isObject(bundle.dev) ||
    !Array.isArray(bundle.dev.cases) ||
    !isObject(bundle.holdout) ||
    !Array.isArray(bundle.evalHistory) ||
    !Array.isArray(bundle.ledger) ||
    !isObject(bundle.integrity)
  ) {
    return failed('缺少必需的字段或数组。')
  }
  add('包格式与版本', true)

  try {
    add(
      '每个本体版本的正文摘要',
      bundle.ontology.versions.every(
        (version) => sha256(stableStringify(version.body)) === version.digest,
      ),
      '至少一个本体版本的 digest 与 body 不一致。',
    )
    const active =
      bundle.ontology.activeVersion === null
        ? undefined
        : bundle.ontology.versions.find((version) => version.version === bundle.ontology.activeVersion)
    add(
      '活动本体版本存在于版本列表',
      bundle.ontology.activeVersion === null || active !== undefined,
      'ontology.activeVersion 找不到对应版本。',
    )
    const activeBody = active?.body
    add(
      '本体版本摘要',
      sha256(stableStringify(bundle.ontology.versions)) === bundle.integrity.ontologyDigest,
      'integrity.ontologyDigest 不一致。',
    )
    add(
      '开发题摘要',
      evalSetHash(bundle.dev.cases) === bundle.dev.digest &&
        bundle.integrity.devCasesDigest === bundle.dev.digest,
      'dev.digest 或 integrity.devCasesDigest 不一致。',
    )
    add(
      '评测历史摘要',
      sha256(stableStringify(bundle.evalHistory)) === bundle.integrity.evalHistoryDigest,
      'integrity.evalHistoryDigest 不一致。',
    )
    add(
      '账本摘要',
      sha256(stableStringify(bundle.ledger)) === bundle.integrity.ledgerDigest,
      'integrity.ledgerDigest 不一致。',
    )

    const { certification, certifiedShape, currentShape, health } = bundle.source
    add(
      '已认证源结构指纹',
      sha256(stableStringify(certifiedShape)) === certification.fingerprint &&
        certification.fingerprint === health.certifiedFingerprint,
      'certification.fingerprint、certifiedShape 或 health.certifiedFingerprint 不一致。',
    )
    add(
      '当前源结构指纹',
      sha256(stableStringify(currentShape)) === health.currentFingerprint,
      '当前 Shape 的 sha256 与 health.currentFingerprint 不一致。',
    )
    const diff = diffSchema(certifiedShape, currentShape)
    add(
      '漂移表列表',
      same(diff.addedTables, health.addedTables) &&
        same(diff.removedTables, health.removedTables) &&
        same(diff.changedTables, health.changedTables),
      'health 的增减表列表不能由两个 Shape 重算。',
    )
    const issues = activeBody ? ontologySchemaIssues(activeBody, currentShape) : []
    add(
      '本体与当前源兼容性',
      same(issues, health.compatibilityIssues) && health.recertifiable === (issues.length === 0),
      'compatibilityIssues / recertifiable 不能由活动本体和当前 Shape 重算。',
    )
    const expectedStatus =
      certification.fingerprint === health.currentFingerprint ? 'certified' : 'drifted'
    add('源结构认证状态', health.status === expectedStatus, 'health.status 与两个指纹不一致。')
    add(
      '盲留出集只含元数据',
      bundle.holdout.configured
        ? typeof bundle.holdout.sha256 === 'string' &&
            /^[a-f0-9]{64}$/.test(bundle.holdout.sha256) &&
            !containsForbiddenKey(
              bundle.holdout,
              new Set(['question', 'expected', 'acceptableCodes', 'cases', 'outcomes']),
            )
        : bundle.holdout.sha256 === undefined,
      'holdout 内含题面/预期字段或缺少哈希。',
    )
    add(
      '盲留出集历史没有逐题报告',
      bundle.evalHistory
        .filter((entry) => entry.kind === 'holdout')
        .every(
          (entry) =>
            !containsForbiddenKey(
              entry,
              new Set(['report', 'question', 'expected', 'acceptableCodes', 'outcomes']),
            ),
        ),
      'holdout 的评测历史含有 report。',
    )
    add(
      '盲留出集哈希与最后一次运行的记录一致',
      !bundle.holdout.configured ||
        !bundle.holdout.lastRun ||
        (bundle.holdout.lastRun.sha256 === bundle.holdout.sha256 &&
          typeof bundle.holdout.lastRun.total === 'number'),
      'holdout.sha256 与 lastRun.sha256 不一致。',
    )
    add(
      '整体包摘要',
      evidenceDigest(bundle) === bundle.integrity.bundleDigest,
      'integrity.bundleDigest 不一致；包内容被改过或序列化方式不对。',
    )
  } catch (error) {
    return failed(`校验时缺少结构：${error instanceof Error ? error.message : String(error)}`)
  }

  return {
    ok: checks.every((check) => check.ok),
    checks,
    bundleDigest: bundle.integrity.bundleDigest,
    sourceStatus: bundle.source.health.status,
  }
}
