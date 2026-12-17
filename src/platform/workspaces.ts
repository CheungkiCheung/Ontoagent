import { randomUUID } from 'node:crypto'
import {
  existsSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { LoadedHoldout } from '../domain/holdout.ts'
import type { DraftPatch, DraftTarget } from '../domain/ontology.ts'
import type { Planner } from '../domain/query.ts'
import type { SourceSnapshot } from '../domain/source.ts'
import { bootstrapOntology } from '../engine/bootstrap.ts'
import { sha256 } from '../engine/digest.ts'
import { applyDraftPatch } from '../engine/draft.ts'
import { applyMutation } from '../engine/mutations.ts'
import { parseHoldoutSet } from '../engine/holdout.ts'
import { ontologySchemaIssues, schemaShape } from '../engine/schema-drift.ts'
import { FileWorkspace } from '../engine/workspace.ts'
import { commerceCases, commerceHints, seedCommerceDatabase } from '../examples/commerce.ts'
import { bootDataAgentKernel } from '../kernel/index.ts'
import { DevCaseError, createDevCase, loadDevCases, saveDevCases } from './dev-cases.ts'
import { loadEvalHistory } from './eval-history.ts'
import {
  createSchemaCertification,
  readSchemaCertification,
  writeSchemaCertification,
} from './schema-certification.ts'
import {
  FailureError,
  dismissFailure as removeFailure,
  loadFailures,
  recordFailure as addFailureRecord,
  saveFailures,
  suggestFailureMutation,
} from './failures.ts'
import { savePlatformMemory } from './memory.ts'
import { loadPlatformMemory } from './memory.ts'
import type {
  CreateSqliteWorkspaceInput,
  OnboardingDraft,
  PlannerInfo,
  PlatformHost,
  PlatformRuntime,
  WorkspaceCounts,
  WorkspaceListing,
} from './types.ts'

const DEMO_ID = 'commerce-demo'
const MAX_SQLITE_BYTES = 8 * 1024 * 1024
const SQLITE_HEADER = 'SQLite format 3\u0000'
const SUGGESTION_IDS = ['revenue-by-region', 'top-products-by-units', 'revenue-east-china']

type WorkspaceErrorCode =
  | 'INVALID_NAME'
  | 'DUPLICATE_NAME'
  | 'INVALID_SQLITE'
  | 'UNSUPPORTED_WAL'
  | 'SOURCE_TOO_LARGE'
  | 'WORKSPACE_NOT_FOUND'
  | 'PROTECTED_WORKSPACE'
  | 'INVALID_HOLDOUT'
  | 'NO_DRAFT'
  | 'SCHEMA_INCOMPATIBLE'

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
  }
}

interface WorkspaceRecord {
  id: string
  name: string
  sourceName: string
  createdAt: string
}

interface WorkspaceManifest {
  version: 1
  activeId: string
  workspaces: WorkspaceRecord[]
}

export interface WorkspaceManagerOptions {
  dataDir: string
  planner: Planner
  plannerInfo: PlannerInfo
  holdout?: LoadedHoldout
  /** Local setup scripts may import larger sources than the browser upload limit. */
  maxSqliteBytes?: number
}

function now(): string {
  return new Date().toISOString()
}

function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temporary, file)
}

function countOntology(ontology: { entities: Record<string, { properties: Record<string, unknown> }>; relations: Record<string, unknown>; metrics: Record<string, unknown> }): WorkspaceCounts {
  const entities = Object.values(ontology.entities)
  return {
    entities: entities.length,
    relations: Object.keys(ontology.relations).length,
    metrics: Object.keys(ontology.metrics).length,
    properties: entities.reduce((total, entity) => total + Object.keys(entity.properties).length, 0),
  }
}

export function isSqliteBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false
  return Buffer.from(bytes.subarray(0, 16)).toString('latin1') === SQLITE_HEADER
}

/** Bytes 18 and 19 describe the file format; 2 means the database uses WAL. */
export function isWalSqliteBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 20 && (bytes[18] === 2 || bytes[19] === 2)
}

/**
 * Owns one Cordis Context per local workspace. A workspace is a directory with
 * its source SQLite file and an independent ontology/candidate history. Only
 * the active workspace's Context accepts requests; switching is explicit.
 */
export class WorkspaceManager implements PlatformHost {
  readonly dataDir: string
  private readonly manifestFile: string
  private readonly workspacesDir: string
  private records: WorkspaceRecord[] = []
  private activeId = ''
  private readonly runtimes = new Map<string, PlatformRuntime>()
  private readonly options: WorkspaceManagerOptions

  constructor(options: WorkspaceManagerOptions) {
    this.options = options
    this.dataDir = resolve(options.dataDir)
    this.manifestFile = join(this.dataDir, 'workspaces.json')
    this.workspacesDir = join(this.dataDir, 'workspaces')
  }

  async initialize(): Promise<void> {
    mkdirSync(this.workspacesDir, { recursive: true })
    let manifest = this.loadManifest()
    if (!manifest) {
      const legacyDatabase = join(this.dataDir, 'commerce.sqlite')
      const legacyWorkspace = join(this.dataDir, 'workspace')
      const demoDir = join(this.workspacesDir, DEMO_ID)
      if (existsSync(legacyDatabase) || existsSync(legacyWorkspace)) {
        mkdirSync(demoDir, { recursive: true })
        const migratedDatabase = this.sourceFile(DEMO_ID)
        const migratedWorkspace = this.workspaceDir(DEMO_ID)
        if (existsSync(legacyDatabase) && !existsSync(migratedDatabase)) {
          renameSync(legacyDatabase, migratedDatabase)
        }
        if (existsSync(legacyWorkspace) && !existsSync(migratedWorkspace)) {
          renameSync(legacyWorkspace, migratedWorkspace)
        }
      }
      manifest = {
        version: 1,
        activeId: DEMO_ID,
        workspaces: [
          {
            id: DEMO_ID,
            name: 'Commerce demo',
            sourceName: 'commerce.sqlite',
            createdAt: now(),
          },
        ],
      }
      this.records = manifest.workspaces
      this.activeId = manifest.activeId
      this.writeManifest()
    } else {
      this.records = manifest.workspaces
      this.activeId = manifest.activeId
    }
    if (!this.records.some((record) => record.id === this.activeId)) {
      this.activeId = this.records[0]?.id ?? ''
    }
    if (!this.activeId) throw new Error('The workspace manifest has no usable active workspace.')
    await this.loadRuntime(this.record(this.activeId))
  }

  current(): PlatformRuntime {
    const runtime = this.runtimes.get(this.activeId)
    if (!runtime) throw new Error('Workspace manager is not initialized.')
    return runtime
  }

  async list(): Promise<WorkspaceListing[]> {
    return this.records.map((record) => {
      const runtime = this.runtimes.get(record.id)
      let ontology = runtime?.ctx.ontology.current
      if (!ontology) {
        try {
          ontology = new FileWorkspace(this.workspaceDir(record.id)).loadActive()
        } catch {
          ontology = undefined
        }
      }
      const draft = runtime ? runtime.draft : this.readDraft(record.id)
      return {
        id: record.id,
        name: record.name,
        sourceLabel: record.sourceName,
        createdAt: record.createdAt,
        isActive: record.id === this.activeId,
        ontologyVersion: ontology?.version ?? null,
        counts: ontology ? countOntology(ontology) : null,
        hasDraft: draft !== null,
        ...(draft ? { draftCreatedAt: draft.createdAt } : {}),
      }
    })
  }

  async activate(id: string): Promise<PlatformRuntime> {
    const record = this.record(id)
    const runtime = await this.loadRuntime(record)
    this.activeId = id
    this.writeManifest()
    return runtime
  }

  async createFromSqlite(input: CreateSqliteWorkspaceInput): Promise<PlatformRuntime> {
    const name = input.name.trim().replace(/\s+/g, ' ')
    if (name.length < 1 || name.length > 60) {
      throw new WorkspaceError('INVALID_NAME', '工作区名称需要 1 到 60 个字符。')
    }
    if (this.records.some((record) => record.name.toLowerCase() === name.toLowerCase())) {
      throw new WorkspaceError('DUPLICATE_NAME', `已有同名工作区「${name}」。`)
    }
    const fileName = basename(input.fileName.trim()).replace(/[\u0000-\u001f]/g, '')
    if (!fileName) throw new WorkspaceError('INVALID_SQLITE', '缺少 SQLite 文件名。')
    const bytes = Buffer.from(input.bytes)
    if (bytes.length === 0) throw new WorkspaceError('INVALID_SQLITE', '上传的文件是空的。')
    const maxSqliteBytes = this.options.maxSqliteBytes ?? MAX_SQLITE_BYTES
    if (bytes.length > maxSqliteBytes) {
      throw new WorkspaceError('SOURCE_TOO_LARGE', `SQLite 文件最大允许 ${maxSqliteBytes / 1024 / 1024} MB。`)
    }
    if (!isSqliteBytes(bytes)) {
      throw new WorkspaceError('INVALID_SQLITE', '这个文件不是有效的 SQLite 数据库。')
    }
    if (isWalSqliteBytes(bytes)) {
      throw new WorkspaceError(
        'UNSUPPORTED_WAL',
        '这个 SQLite 使用 WAL 模式，主文件可能缺少还没写回的更改。请先执行 PRAGMA wal_checkpoint(TRUNCATE) 并关闭写入连接，再上传单文件。',
      )
    }

    const id = `ws-${randomUUID().replaceAll('-', '').slice(0, 10)}`
    const record: WorkspaceRecord = { id, name, sourceName: fileName, createdAt: now() }
    const directory = this.workspaceRoot(id)
    mkdirSync(directory, { recursive: true })
    writeFileSync(this.sourceFile(id), bytes)

    const previousActiveId = this.activeId
    let runtime: PlatformRuntime | undefined
    let readingInput = true
    try {
      runtime = await this.loadRuntime(record)
      const snapshot = runtime.ctx.source.snapshot()
      readingInput = false
      if (snapshot.tables.length === 0) {
        throw new WorkspaceError('INVALID_SQLITE', '这个 SQLite 数据库里没有可读取的表。')
      }
      const { body, notes } = bootstrapOntology(snapshot)
      runtime.draft = { createdAt: now(), notes, body }
      this.saveDraft(id, runtime.draft)
      this.records.push(record)
      this.activeId = id
      this.writeManifest()
      return runtime
    } catch (error) {
      this.runtimes.delete(id)
      if (runtime) await runtime.ctx.fiber.dispose()
      rmSync(directory, { recursive: true, force: true })
      this.records = this.records.filter((item) => item.id !== id)
      this.activeId = previousActiveId
      if (readingInput && !(error instanceof WorkspaceError)) {
        console.warn(`Could not read uploaded SQLite for workspace ${id}: ${error instanceof Error ? error.message : String(error)}`)
        throw new WorkspaceError(
          'INVALID_SQLITE',
          '这个 SQLite 文件无法读取，可能已损坏，或用了当前不支持的单文件布局。',
        )
      }
      throw error
    }
  }

  async publishDraft(): Promise<PlatformRuntime> {
    const runtime = this.current()
    if (!runtime.draft) throw new WorkspaceError('NO_DRAFT', '当前工作区没有待发布的本体草稿。')
    const snapshot = runtime.ctx.source.snapshot()
    const issues = ontologySchemaIssues(runtime.draft.body, schemaShape(snapshot))
    if (issues.length > 0) {
      throw new WorkspaceError(
        'SCHEMA_INCOMPATIBLE',
        `这份草稿与当前源结构不兼容，不能发布：${issues.slice(0, 3).join('；')}${issues.length > 3 ? `（另有 ${issues.length - 3} 处）` : ''}`,
      )
    }
    runtime.ctx.ontology.publish(runtime.draft.body, { reason: 'Onboarding review approved' })
    runtime.draft = null
    rmSync(this.draftFile(runtime.id), { force: true })
    this.certifySchema(runtime, snapshot, 'published')
    return runtime
  }

  async updateDraft(target: DraftTarget, patch: DraftPatch): Promise<PlatformRuntime> {
    const runtime = this.current()
    if (!runtime.draft) throw new WorkspaceError('NO_DRAFT', '当前工作区没有待发布的本体草稿。')
    const body = applyDraftPatch(runtime.draft.body, target, patch, now())
    runtime.draft = { ...runtime.draft, body }
    this.saveDraft(runtime.id, runtime.draft)
    return runtime
  }

  async addDevCase(input: unknown): Promise<PlatformRuntime> {
    const runtime = this.current()
    const added = createDevCase(input, runtime.cases)
    runtime.cases.push(added)
    try {
      saveDevCases(runtime.ctx.ontology.workspaceDir, runtime.cases)
    } catch (error) {
      runtime.cases.pop()
      throw error
    }
    this.afterDevSetChanged(runtime, 'dev-case/added', added.id)
    return runtime
  }

  async removeDevCase(id: string): Promise<PlatformRuntime> {
    const runtime = this.current()
    const index = runtime.cases.findIndex((testCase) => testCase.id === id)
    if (index < 0) throw new DevCaseError('CASE_NOT_FOUND', '找不到这条开发题。')
    const [removed] = runtime.cases.splice(index, 1)
    try {
      saveDevCases(runtime.ctx.ontology.workspaceDir, runtime.cases)
    } catch (error) {
      runtime.cases.splice(index, 0, removed!)
      throw error
    }
    this.afterDevSetChanged(runtime, 'dev-case/removed', id)
    return runtime
  }

  async recordFailure(input: unknown): Promise<PlatformRuntime> {
    const runtime = this.current()
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new FailureError('INVALID_FAILURE', 'failure must be an object.')
    }
    addFailureRecord(runtime.failures, input as Record<string, unknown>, now())
    saveFailures(runtime.ctx.ontology.workspaceDir, runtime.failures)
    return runtime
  }

  async dismissFailure(id: string): Promise<PlatformRuntime> {
    const runtime = this.current()
    removeFailure(runtime.failures, id)
    saveFailures(runtime.ctx.ontology.workspaceDir, runtime.failures)
    return runtime
  }

  async proposeFailure(id: string) {
    const runtime = this.current()
    const failure = runtime.failures.find((item) => item.id === id)
    if (!failure) throw new FailureError('FAILURE_NOT_FOUND', '找不到这条失败记录。')
    const ontology = runtime.ctx.ontology.current
    if (!ontology) {
      throw new FailureError('NO_SUFFICIENT_EVIDENCE', '还没有发布本体，不能从失败问题生成候选。')
    }
    const suggestion = suggestFailureMutation(failure, ontology)
    if (!suggestion) {
      throw new FailureError('NO_SUFFICIENT_EVIDENCE', '这条失败暂时没有可自动生成的变更，请用同义词表单手动提议。')
    }
    const candidate = runtime.ctx.evolution.propose(suggestion.mutation, {
      reason: `来自失败问题：${failure.question}`,
      evidence: [...suggestion.evidence, `question:${failure.question}`],
    })
    failure.lastCandidateId = candidate.id
    saveFailures(runtime.ctx.ontology.workspaceDir, runtime.failures)
    return candidate
  }

  async previewFailureSolution(id: string) {
    const runtime = this.current()
    const failure = runtime.failures.find((item) => item.id === id)
    if (!failure) throw new FailureError('FAILURE_NOT_FOUND', '找不到这条失败记录。')
    const ontology = runtime.ctx.ontology.current
    if (!ontology) {
      throw new FailureError('NO_SUFFICIENT_EVIDENCE', '还没有发布本体，不能预览候选答案。')
    }
    const suggestion = suggestFailureMutation(failure, ontology)
    if (!suggestion) {
      throw new FailureError('NO_SUFFICIENT_EVIDENCE', '这条失败暂时没有可自动生成的变更。')
    }
    const after = applyMutation(ontology, suggestion.mutation)
    return runtime.ctx.agent.askWithOntology(failure.question, {
      ...ontology,
      ...after,
      version: `${ontology.version}+candidate`,
    })
  }

  async recertifySchema(note: string): Promise<PlatformRuntime> {
    const runtime = this.current()
    const snapshot = runtime.ctx.source.snapshot()
    const ontology = runtime.ctx.ontology.current
    if (!ontology) throw new WorkspaceError('NO_DRAFT', '还没有发布本体，不能做源结构认证。')
    const issues = ontologySchemaIssues(ontology, schemaShape(snapshot))
    if (issues.length > 0) {
      throw new WorkspaceError(
        'SCHEMA_INCOMPATIBLE',
        `当前本体与源结构有 ${issues.length} 处不兼容，不能直接重新认证。请先重建草稿：${issues.slice(0, 2).join('；')}`,
      )
    }
    const previousFingerprint = runtime.schemaCertification.certification.fingerprint
    const noteText = note.trim().slice(0, 500)
    runtime.schemaCertification = createSchemaCertification(
      snapshot,
      ontology.version,
      'recertified',
      {
        certifiedAt: now(),
        ...(noteText ? { note: noteText } : {}),
        previousFingerprint,
      },
    )
    writeSchemaCertification(runtime.ctx.ontology.workspaceDir, runtime.schemaCertification)
    new FileWorkspace(runtime.ctx.ontology.workspaceDir).appendLedger({
      type: 'schema/recertified',
      at: now(),
      ontologyVersion: ontology.version,
      operator: 'local-admin',
      previousFingerprint,
      fingerprint: runtime.schemaCertification.certification.fingerprint,
      ...(noteText ? { note: noteText } : {}),
    })
    return runtime
  }

  private certifySchema(
    runtime: PlatformRuntime,
    snapshot: SourceSnapshot,
    method: 'initial' | 'published',
  ): void {
    runtime.schemaCertification = createSchemaCertification(
      snapshot,
      runtime.ctx.ontology.current?.version ?? null,
      method,
      { certifiedAt: now() },
    )
    writeSchemaCertification(runtime.ctx.ontology.workspaceDir, runtime.schemaCertification)
  }

  async redraftFromSource(): Promise<PlatformRuntime> {
    const runtime = this.current()
    const snapshot = runtime.ctx.source.snapshot()
    if (snapshot.tables.length === 0) {
      throw new WorkspaceError('INVALID_SQLITE', '当前源没有可读取的表，不能重建草稿。')
    }
    const { body, notes } = bootstrapOntology(snapshot)
    runtime.draft = { createdAt: now(), notes, body }
    this.saveDraft(runtime.id, runtime.draft)
    new FileWorkspace(runtime.ctx.ontology.workspaceDir).appendLedger({
      type: 'schema/redraft_from_source',
      at: now(),
      ontologyVersion: runtime.ctx.ontology.current?.version ?? null,
      operator: 'local-admin',
      note: '从当前源结构重建草稿，等待人工复核后发布。',
    })
    return runtime
  }

  private afterDevSetChanged(runtime: PlatformRuntime, type: string, caseId: string): void {
    runtime.lastDevRun = null
    runtime.ctx.evolution.invalidatePendingEvaluations('The workspace dev question set changed.')
    new FileWorkspace(runtime.ctx.ontology.workspaceDir).appendLedger({
      type,
      caseId,
      count: runtime.cases.length,
    })
    try {
      savePlatformMemory(runtime)
    } catch (error) {
      console.warn(`Could not persist workspace memory after a dev-set change: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async deleteWorkspace(id: string): Promise<PlatformRuntime> {
    if (id === DEMO_ID) {
      throw new WorkspaceError('PROTECTED_WORKSPACE', 'Commerce demo 是示例工作区，不能删除。')
    }
    this.record(id)
    const wasActive = this.activeId === id
    let fallback: PlatformRuntime | undefined
    if (wasActive) {
      const fallbackRecord = this.records.find((record) => record.id === DEMO_ID && record.id !== id)
      if (!fallbackRecord) throw new WorkspaceError('PROTECTED_WORKSPACE', '需要先保留至少一个工作区。')
      fallback = await this.loadRuntime(fallbackRecord)
    }
    const runtime = this.runtimes.get(id)
    if (runtime) {
      this.runtimes.delete(id)
      await runtime.ctx.fiber.dispose()
    }
    this.records = this.records.filter((record) => record.id !== id)
    if (fallback) this.activeId = fallback.id
    this.writeManifest()
    rmSync(this.workspaceRoot(id), { recursive: true, force: true })
    return this.current()
  }

  async dispose(): Promise<void> {
    for (const runtime of this.runtimes.values()) await runtime.ctx.fiber.dispose()
    this.runtimes.clear()
  }

  private async loadRuntime(record: WorkspaceRecord): Promise<PlatformRuntime> {
    const existing = this.runtimes.get(record.id)
    if (existing) return existing
    const source = this.sourceFile(record.id)
    const workspace = this.workspaceDir(record.id)
    mkdirSync(workspace, { recursive: true })
    if (record.id === DEMO_ID && !existsSync(source)) seedCommerceDatabase(source)
    if (!existsSync(source)) throw new Error(`Source missing for workspace ${record.name}.`)

    const persistedCases = loadDevCases(workspace)
    const cases = persistedCases ?? (record.id === DEMO_ID ? structuredClone(commerceCases) : [])
    const ctx = await bootDataAgentKernel({
      workspaceDir: workspace,
      databasePath: source,
      cases,
      planner: this.options.planner,
      now: () => now(),
    })

    if (record.id === DEMO_ID && !ctx.ontology.current) {
      const snapshot = ctx.source.snapshot()
      const { body, notes } = bootstrapOntology(snapshot, commerceHints)
      ctx.ontology.publish(body, { reason: 'Initial platform onboarding' })
      if (notes.length > 0) console.log(`Onboarding notes: ${notes.join(' ')}`)
    }

    let schemaCertification = readSchemaCertification(workspace)
    if (!schemaCertification) {
      schemaCertification = createSchemaCertification(
        ctx.source.snapshot(),
        ctx.ontology.current?.version ?? null,
        'initial',
        { certifiedAt: now(), note: 'Initial source baseline' },
      )
      writeSchemaCertification(workspace, schemaCertification)
    }

    const suggestions =
      record.id === DEMO_ID
        ? SUGGESTION_IDS.map((id) => commerceCases.find((testCase) => testCase.id === id)?.question).filter(
            (question): question is string => Boolean(question),
          )
        : []
    const memory = loadPlatformMemory(workspace)
    const holdout =
      this.readWorkspaceHoldout(record.id) ??
      (record.id === DEMO_ID ? this.options.holdout : undefined)
    const runtime: PlatformRuntime = {
      id: record.id,
      name: record.name,
      sourceLabel: record.sourceName,
      ctx,
      cases,
      planner: this.options.planner,
      plannerInfo: this.options.plannerInfo,
      suggestions,
      ...(holdout ? { holdout } : {}),
      recentAsks: memory.recentAsks,
      lastDevRun: memory.lastDevRun,
      lastHoldoutRun: memory.lastHoldoutRun,
      evalHistory: loadEvalHistory(workspace),
      schemaCertification,
      failures: loadFailures(workspace),
      draft: this.readDraft(record.id),
    }
    this.runtimes.set(record.id, runtime)
    return runtime
  }

  private record(id: string): WorkspaceRecord {
    const record = this.records.find((item) => item.id === id)
    if (!record) throw new WorkspaceError('WORKSPACE_NOT_FOUND', '找不到这个工作区。')
    return record
  }

  private workspaceRoot(id: string): string {
    return join(this.workspacesDir, id)
  }

  private sourceFile(id: string): string {
    return join(this.workspaceRoot(id), 'source.sqlite')
  }

  private workspaceDir(id: string): string {
    return join(this.workspaceRoot(id), 'workspace')
  }

  private draftFile(id: string): string {
    return join(this.workspaceRoot(id), 'drafts', 'onboarding.json')
  }

  private holdoutFile(id: string): string {
    return join(this.workspaceRoot(id), 'holdout.json')
  }

  private readWorkspaceHoldout(id: string): LoadedHoldout | undefined {
    const file = this.holdoutFile(id)
    if (!existsSync(file)) return undefined
    try {
      const text = readFileSync(file, 'utf8')
      return { set: parseHoldoutSet(text), sha256: sha256(text) }
    } catch (error) {
      console.warn(
        `Ignored an unreadable holdout for workspace ${id}: ${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }

  async bindHoldout(input: unknown): Promise<PlatformRuntime> {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new WorkspaceError('INVALID_HOLDOUT', 'holdout upload must be an object.')
    }
    const raw = (input as Record<string, unknown>).dataBase64
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new WorkspaceError('INVALID_HOLDOUT', '缺少盲留出集文件内容。')
    }
    const bytes = Buffer.from(raw, 'base64')
    if (bytes.length === 0) throw new WorkspaceError('INVALID_HOLDOUT', '盲留出集文件是空的。')
    if (bytes.length > 4 * 1024 * 1024) {
      throw new WorkspaceError('INVALID_HOLDOUT', '盲留出集文件不能超过 4 MB。')
    }
    const text = bytes.toString('utf8')
    let set
    try {
      set = parseHoldoutSet(text)
    } catch (error) {
      throw new WorkspaceError(
        'INVALID_HOLDOUT',
        `盲留出集文件无效：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const runtime = this.current()
    const file = this.holdoutFile(runtime.id)
    mkdirSync(dirname(file), { recursive: true })
    const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
    writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
    chmodSync(file, 0o600)
    runtime.holdout = { set, sha256: sha256(text) }
    runtime.lastHoldoutRun = null
    try {
      savePlatformMemory(runtime)
    } catch (error) {
      console.warn(
        `Could not persist workspace memory after binding a holdout: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return runtime
  }

  private readDraft(id: string): OnboardingDraft | null {
    const file = this.draftFile(id)
    if (!existsSync(file)) return null
    try {
      const draft = JSON.parse(readFileSync(file, 'utf8')) as OnboardingDraft
      if (typeof draft.createdAt !== 'string' || !draft.body) return null
      return { createdAt: draft.createdAt, notes: Array.isArray(draft.notes) ? draft.notes : [], body: draft.body }
    } catch {
      console.warn(`Ignored an unreadable onboarding draft for workspace ${id}.`)
      return null
    }
  }

  private saveDraft(id: string, draft: OnboardingDraft): void {
    writeJsonAtomic(this.draftFile(id), draft)
  }

  private loadManifest(): WorkspaceManifest | null {
    if (!existsSync(this.manifestFile)) return null
    const manifest = JSON.parse(readFileSync(this.manifestFile, 'utf8')) as WorkspaceManifest
    if (manifest.version !== 1 || !Array.isArray(manifest.workspaces)) {
      throw new Error('Unsupported workspace manifest.')
    }
    return manifest
  }

  private writeManifest(): void {
    const manifest: WorkspaceManifest = {
      version: 1,
      activeId: this.activeId,
      workspaces: this.records,
    }
    writeJsonAtomic(this.manifestFile, manifest)
  }
}
