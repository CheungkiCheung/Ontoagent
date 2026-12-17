import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'
import type { MetricDefinitionValue, OntologyMutation } from '../domain/evolution.ts'
import type { HoldoutRunRecord } from '../domain/holdout.ts'
import { HOLDOUT_SCORING_VERSION } from '../domain/holdout.ts'
import {
  toOntologyBody,
  type Aggregation,
  type DraftPatch,
  type DraftTarget,
  type JsonScalar,
  type MetricPredicate,
  type Ontology,
} from '../domain/ontology.ts'
import { runEval } from '../engine/evaluate.ts'
import { OntologyMutationError } from '../engine/mutations.ts'
import { DraftEditError } from '../engine/draft.ts'
import { evaluateHoldout } from '../engine/holdout.ts'
import { FileWorkspace } from '../engine/workspace.ts'
import { EvolutionError } from '../kernel/services.ts'
import type { EvalHistoryEntry, PlatformHost, PlatformRuntime } from './types.ts'
import { WorkspaceError } from './workspaces.ts'
import { savePlatformMemory } from './memory.ts'
import { DevCaseError } from './dev-cases.ts'
import { appendEvalHistory, evalSetHash } from './eval-history.ts'
import { buildSchemaHealth } from './schema-certification.ts'
import { buildAuditTimeline } from './audit.ts'
import { FailureError } from './failures.ts'
import { suggestFailureMutation } from './failures.ts'
import { buildEvidenceBundle } from './evidence.ts'

export type { PlannerInfo, RecentAsk, DevRun } from './types.ts'

export interface PlatformServerOptions {
  host?: string
  port?: number
  staticDir?: string
  now?: () => string
  quiet?: boolean
}

export interface RunningPlatformServer {
  server: Server
  host: string
  port: number
  url: string
  close(): Promise<void>
}

class HttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 1_000_000,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body is larger than allowed.')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new HttpError(400, 'INVALID_BODY', 'Request body must be a JSON object.')
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.')
  }
}

/**
 * The server is local, not private to the browser's origin model. A hostile
 * page could otherwise submit a simple text/plain POST to localhost. State
 * changes therefore need JSON (which triggers CORS preflight) and must not
 * arrive from a cross-site context.
 */
function assertLocalJsonMutation(req: IncomingMessage): void {
  const method = req.method ?? 'GET'
  if (method === 'GET' || method === 'HEAD') return
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'State-changing API requests need content-type application/json.')
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    throw new HttpError(403, 'CROSS_SITE_REQUEST', 'Cross-site state-changing requests are not allowed.')
  }
  const origin = req.headers.origin
  if (origin === undefined) return
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new HttpError(403, 'BAD_ORIGIN', 'The request origin is not valid.')
  }
  const localHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]'
  if (!localHost || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new HttpError(403, 'BAD_ORIGIN', 'State-changing requests must come from a local origin.')
  }
}

function requireString(body: Record<string, unknown>, field: string, max = 4000): string {
  const value = body[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HttpError(400, 'INVALID_FIELD', `${field} must be a non-empty string.`)
  }
  if (value.length > max) throw new HttpError(400, 'INVALID_FIELD', `${field} is too long.`)
  return value.trim()
}

function optionalString(body: Record<string, unknown>, field: string, max = 4000): string | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new HttpError(400, 'INVALID_FIELD', `${field} must be a string.`)
  if (value.length > max) throw new HttpError(400, 'INVALID_FIELD', `${field} is too long.`)
  return value.trim() || undefined
}

function optionalStringArray(body: Record<string, unknown>, field: string): string[] | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new HttpError(400, 'INVALID_FIELD', `${field} must be an array of strings.`)
  }
  return value.map((item) => (item as string).slice(0, 1000))
}

function parseMetricDefinition(value: unknown): MetricDefinitionValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_MUTATION', 'mutation.definition must be an object.')
  }
  const input = value as Record<string, unknown>
  const allowed = new Set(['agg', 'property', 'where', 'scale', 'unit'])
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new HttpError(400, 'INVALID_MUTATION', `Unknown metric definition field: ${key}.`)
    }
  }
  const aggregations = new Set(['sum', 'count', 'count-distinct', 'avg', 'max', 'min'])
  if (typeof input.agg !== 'string' || !aggregations.has(input.agg)) {
    throw new HttpError(400, 'INVALID_MUTATION', 'mutation.definition.agg is not supported.')
  }
  const definition: MetricDefinitionValue = { agg: input.agg as Aggregation }
  if (input.property !== undefined) {
    if (typeof input.property !== 'string' || input.property.length > 100) {
      throw new HttpError(400, 'INVALID_MUTATION', 'mutation.definition.property must be a short string.')
    }
    if (input.property.trim()) definition.property = input.property.trim()
  }
  if (input.where !== undefined) {
    if (!Array.isArray(input.where)) {
      throw new HttpError(400, 'INVALID_MUTATION', 'mutation.definition.where must be an array.')
    }
    const isScalar = (item: unknown): item is JsonScalar =>
      typeof item === 'string' ||
      typeof item === 'number' ||
      typeof item === 'boolean' ||
      item === null
    const filters: MetricPredicate[] = input.where.map((item) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new HttpError(400, 'INVALID_MUTATION', 'Each where filter must be an object.')
      }
      const filter = item as Record<string, unknown>
      if (typeof filter.field !== 'string' || !filter.field.includes('.')) {
        throw new HttpError(400, 'INVALID_MUTATION', 'Each where filter needs a field ref.')
      }
      if (filter.op !== 'eq' && filter.op !== 'in') {
        throw new HttpError(400, 'INVALID_MUTATION', 'Metric where op must be eq or in.')
      }
      if (filter.op === 'in') {
        if (!Array.isArray(filter.value) || !filter.value.every(isScalar)) {
          throw new HttpError(400, 'INVALID_MUTATION', 'An in filter needs an array of scalar values.')
        }
      } else if (!isScalar(filter.value)) {
        throw new HttpError(400, 'INVALID_MUTATION', 'An eq filter needs one scalar value.')
      }
      return {
        field: filter.field as MetricPredicate['field'],
        op: filter.op,
        value: filter.value as MetricPredicate['value'],
      }
    })
    definition.where = filters
  }
  if (input.scale !== undefined) {
    if (typeof input.scale !== 'number' || !Number.isFinite(input.scale)) {
      throw new HttpError(400, 'INVALID_MUTATION', 'mutation.definition.scale must be a finite number.')
    }
    definition.scale = input.scale
  }
  if (input.unit !== undefined) {
    if (typeof input.unit !== 'string' || input.unit.length > 40) {
      throw new HttpError(400, 'INVALID_MUTATION', 'mutation.definition.unit must be short text.')
    }
    if (input.unit.trim()) definition.unit = input.unit.trim()
  }
  return definition
}

function parseMutation(body: Record<string, unknown>): OntologyMutation {
  const raw = body.mutation
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HttpError(400, 'INVALID_MUTATION', 'mutation must be an object.')
  }
  const mutation = raw as Record<string, unknown>
  if (mutation.type === 'set-metric-definition') {
    return {
      type: 'set-metric-definition',
      metric: requireString(mutation, 'metric', 100),
      definition: parseMetricDefinition(mutation.definition),
    }
  }
  const synonym = mutation.synonym
  if (typeof synonym !== 'string' || synonym.trim().length === 0) {
    throw new HttpError(400, 'INVALID_MUTATION', 'mutation.synonym must be a non-empty string.')
  }
  if (mutation.type === 'add-metric-synonym') {
    if (typeof mutation.metric !== 'string' || mutation.metric.trim() === '') {
      throw new HttpError(400, 'INVALID_MUTATION', 'mutation.metric is required.')
    }
    return { type: 'add-metric-synonym', metric: mutation.metric, synonym: synonym.trim() }
  }
  if (mutation.type === 'add-property-synonym') {
    if (
      typeof mutation.entity !== 'string' ||
      typeof mutation.property !== 'string' ||
      mutation.entity.trim() === '' ||
      mutation.property.trim() === ''
    ) {
      throw new HttpError(400, 'INVALID_MUTATION', 'mutation.entity and mutation.property are required.')
    }
    return {
      type: 'add-property-synonym',
      entity: mutation.entity,
      property: mutation.property,
      synonym: synonym.trim(),
    }
  }
  throw new HttpError(400, 'INVALID_MUTATION', 'This change type is not supported by the workbench yet.')
}

function parseDraftTarget(body: Record<string, unknown>): DraftTarget {
  const raw = body.target
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HttpError(400, 'INVALID_TARGET', 'target must be an object.')
  }
  const target = raw as Record<string, unknown>
  if (target.kind === 'entity') {
    return { kind: 'entity', name: requireString(target, 'name', 100) }
  }
  if (target.kind === 'property') {
    return {
      kind: 'property',
      entity: requireString(target, 'entity', 100),
      property: requireString(target, 'property', 100),
    }
  }
  if (target.kind === 'metric') {
    return { kind: 'metric', name: requireString(target, 'name', 100) }
  }
  throw new HttpError(400, 'INVALID_TARGET', 'target.kind must be entity, property or metric.')
}

function parseDraftPatch(body: Record<string, unknown>): DraftPatch {
  const raw = body.patch
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HttpError(400, 'INVALID_PATCH', 'patch must be an object.')
  }
  const input = raw as Record<string, unknown>
  const allowed = new Set(['label', 'description', 'synonyms', 'agg', 'property'])
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new HttpError(400, 'INVALID_PATCH', `Unknown patch field: ${key}.`)
  }
  const patch: DraftPatch = {}
  for (const field of ['label', 'description', 'property'] as const) {
    if (input[field] !== undefined) {
      if (typeof input[field] !== 'string') {
        throw new HttpError(400, 'INVALID_PATCH', `${field} must be a string.`)
      }
      patch[field] = input[field] as string
    }
  }
  if (input.synonyms !== undefined) {
    if (!Array.isArray(input.synonyms) || !input.synonyms.every((item) => typeof item === 'string')) {
      throw new HttpError(400, 'INVALID_PATCH', 'synonyms must be an array of strings.')
    }
    patch.synonyms = input.synonyms as string[]
  }
  if (input.agg !== undefined) {
    if (typeof input.agg !== 'string') throw new HttpError(400, 'INVALID_PATCH', 'agg must be a string.')
    patch.agg = input.agg as DraftPatch['agg']
  }
  return patch
}

function versionMetadata(ontology: Ontology) {
  return {
    version: ontology.version,
    createdAt: ontology.createdAt,
    parent: ontology.parent,
    reason: ontology.reason,
  }
}

function counts(ontology: Ontology) {
  return {
    entities: Object.keys(ontology.entities).length,
    relations: Object.keys(ontology.relations).length,
    metrics: Object.keys(ontology.metrics).length,
    properties: Object.values(ontology.entities).reduce(
      (total, entity) => total + Object.keys(entity.properties).length,
      0,
    ),
  }
}

function fallbackSuggestions(ontology: Ontology | undefined): string[] {
  if (!ontology) return []
  return Object.values(ontology.metrics)
    .slice(0, 3)
    .map((metric) => `${metric.label} 是多少？`)
}

function serveStatic(res: ServerResponse, urlPath: string, staticDir: string): void {
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath)
  } catch {
    throw new HttpError(400, 'INVALID_PATH', 'Invalid URL path.')
  }
  const root = resolve(staticDir)
  let filePath = resolve(root, `.${decoded}`)
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    throw new HttpError(400, 'INVALID_PATH', 'Invalid URL path.')
  }
  let exists = existsSync(filePath) && statSync(filePath).isFile()
  if (!exists && !extname(decoded)) {
    filePath = resolve(root, 'index.html')
    exists = existsSync(filePath)
  }
  if (!exists) {
    sendText(res, 404, 'Not found. Run pnpm web:build, then reload the page.')
    return
  }
  const type = CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
  const content = readFileSync(filePath)
  res.writeHead(200, {
    'content-type': type,
    'content-length': content.length,
    'cache-control': extname(filePath) === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  })
  res.end(content)
}

function errorResponse(res: ServerResponse, error: unknown): void {
  if (error instanceof HttpError) {
    sendJson(res, error.status, { error: { code: error.code, message: error.message } })
    return
  }
  if (error instanceof EvolutionError) {
    const status = error.code === 'UNKNOWN_CANDIDATE' ? 404 : 409
    sendJson(res, status, { error: { code: error.code, message: error.message } })
    return
  }
  if (error instanceof OntologyMutationError) {
    sendJson(res, 400, { error: { code: error.code, message: error.message } })
    return
  }
  if (error instanceof DraftEditError) {
    sendJson(res, 400, { error: { code: error.code, message: error.message } })
    return
  }
  if (error instanceof DevCaseError) {
    const status =
      error.code === 'CASE_NOT_FOUND' ? 404 : error.code === 'DUPLICATE_CASE' ? 409 : 400
    sendJson(res, status, { error: { code: error.code, message: error.message } })
    return
  }
  if (error instanceof FailureError) {
    const status = error.code === 'FAILURE_NOT_FOUND' ? 404 : 400
    sendJson(res, status, { error: { code: error.code, message: error.message } })
    return
  }
  if (error instanceof WorkspaceError) {
    const status =
      error.code === 'WORKSPACE_NOT_FOUND'
        ? 404
        : error.code === 'DUPLICATE_NAME' ||
            error.code === 'NO_DRAFT' ||
            error.code === 'PROTECTED_WORKSPACE' ||
            error.code === 'SCHEMA_INCOMPATIBLE'
          ? 409
          : error.code === 'SOURCE_TOO_LARGE'
            ? 413
            : 400
    sendJson(res, status, { error: { code: error.code, message: error.message } })
    return
  }
  console.error(error)
  if (!res.headersSent) {
    sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Internal server error.' } })
  } else {
    res.end()
  }
}

export async function startPlatformServer(
  workspaces: PlatformHost,
  options: PlatformServerOptions = {},
): Promise<RunningPlatformServer> {
  const bindHost = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? 4320
  const staticDir = options.staticDir
  const now = options.now ?? (() => new Date().toISOString())

  async function buildState(runtime: PlatformRuntime) {
    const ctx = runtime.ctx
    const current = ctx.ontology.current
    const holdout = runtime.holdout
    const schemaHealth = buildSchemaHealth(runtime.schemaCertification, ctx.source.snapshot(), current)
    return {
      workspace: {
        id: runtime.id,
        name: runtime.name,
        sourceLabel: runtime.sourceLabel,
      },
      workspaces: await workspaces.list(),
      planner: runtime.plannerInfo,
      ontology: current
        ? {
            ...versionMetadata(current),
            counts: counts(current),
          }
        : null,
      versions: ctx.ontology
        .listVersions()
        .slice()
        .reverse()
        .map((version) => {
          const ontology = ctx.ontology.get(version)
          return ontology
            ? {
                ...versionMetadata(ontology),
                isActive: version === current?.version,
              }
            : null
        })
        .filter((item) => item !== null),
      candidates: ctx.evolution.list(),
      dev: {
        cases: runtime.cases.map((testCase) => ({
          id: testCase.id,
          question: testCase.question,
          expected: testCase.expected,
          ...(testCase.expectClarification ? { expectClarification: true } : {}),
          ...(testCase.acceptableCodes ? { acceptableCodes: testCase.acceptableCodes } : {}),
        })),
        lastRun: runtime.lastDevRun,
      },
      holdout: {
        configured: holdout !== undefined,
        ...(holdout
          ? {
              name: holdout.set.name,
              version: holdout.set.version,
              caseCount: holdout.set.cases.length,
              sha256: holdout.sha256,
            }
          : {}),
        lastRun: runtime.lastHoldoutRun,
      },
      recentAsks: runtime.recentAsks,
      failures: runtime.failures.map((failure) => {
        const suggestion = current ? suggestFailureMutation(failure, current) : undefined
        return { ...failure, ...(suggestion ? { suggestion } : {}) }
      }),
      evalHistory: runtime.evalHistory.slice().reverse(),
      schemaHealth,
      suggestions: runtime.suggestions.length > 0 ? runtime.suggestions : fallbackSuggestions(current),
      onboarding: runtime.draft
        ? {
            createdAt: runtime.draft.createdAt,
            notes: runtime.draft.notes,
            body: runtime.draft.body,
          }
        : null,
    }
  }

  function remember(runtime: PlatformRuntime): void {
    try {
      savePlatformMemory(runtime)
    } catch (error) {
      console.error(`[platform] Could not persist workspace memory: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET'
    const runtime = workspaces.current()
    const ctx = runtime.ctx
    const requireCurrentOntology = (): Ontology => {
      const current = ctx.ontology.current
      if (!current) {
        throw new HttpError(409, 'NO_ONTOLOGY', '还没有发布本体。请先在数据源页审核并发布本体。')
      }
      return current
    }
    const requireCertifiedSource = (): void => {
      const health = buildSchemaHealth(runtime.schemaCertification, ctx.source.snapshot(), ctx.ontology.current)
      if (health.status === 'drifted') {
        throw new HttpError(
          409,
          'SCHEMA_DRIFTED',
          '源数据库结构在审核后已经变化，旧认证已失效。请在页面顶部查看漂移说明，并重新认证或重建草稿。',
        )
      }
    }
    if (url.pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, service: 'ontoagent-platform', startedAt: now() })
      return
    }
    if (url.pathname === '/api/state' && method === 'GET') {
      sendJson(res, 200, await buildState(runtime))
      return
    }
    if (url.pathname === '/api/evidence' && method === 'GET') {
      sendJson(res, 200, buildEvidenceBundle(runtime))
      return
    }
    if (url.pathname === '/api/audit' && method === 'GET') {
      sendJson(res, 200, buildAuditTimeline(runtime))
      return
    }
    if (url.pathname === '/api/ontology' && method === 'GET') {
      const requested = url.searchParams.get('version')
      const current = ctx.ontology.current
      const version = requested ?? current?.version
      if (!version || !/^v\d+$/.test(version)) {
        throw new HttpError(404, 'NO_ONTOLOGY', 'No ontology has been published yet.')
      }
      const ontology = ctx.ontology.get(version)
      if (!ontology) throw new HttpError(404, 'UNKNOWN_VERSION', `Unknown ontology version: ${version}`)
      sendJson(res, 200, {
        ontology,
        activeVersion: current?.version ?? null,
        versions: ctx.ontology
          .listVersions()
          .slice()
          .reverse()
          .map((candidate) => {
            const item = ctx.ontology.get(candidate)
            return item ? { ...versionMetadata(item), isActive: item.version === current?.version } : null
          })
          .filter((item) => item !== null),
      })
      return
    }
    if (url.pathname === '/api/ask' && method === 'POST') {
      const body = await readJsonBody(req)
      const question = requireString(body, 'question', 2000)
      requireCertifiedSource()
      const result = await ctx.agent.ask(question)
      runtime.recentAsks.unshift({
        at: now(),
        question,
        status: result.status,
        ...(result.status === 'answered' ? { ontologyVersion: result.ontologyVersion } : { code: result.code }),
        latencyMs: result.latencyMs,
      })
      runtime.recentAsks.splice(8)
      if (result.status !== 'answered' && result.code !== 'NO_ONTOLOGY') {
        try {
          await workspaces.recordFailure({
            question,
            status: result.status,
            code: result.code,
            ontologyVersion: ctx.ontology.current?.version,
          })
        } catch (error) {
          console.error(
            `[platform] Could not record a failed question: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      remember(runtime)
      sendJson(res, 200, result)
      return
    }
    if (url.pathname === '/api/evolution/propose' && method === 'POST') {
      requireCertifiedSource()
      const body = await readJsonBody(req)
      const mutation = parseMutation(body)
      const reason = optionalString(body, 'reason', 2000) ?? 'Proposed in the workbench.'
      const evidence = optionalStringArray(body, 'evidence') ?? []
      sendJson(res, 200, { candidate: ctx.evolution.propose(mutation, { reason, evidence }) })
      return
    }
    if (url.pathname === '/api/evolution/evaluate' && method === 'POST') {
      requireCertifiedSource()
      const body = await readJsonBody(req)
      const candidateId = requireString(body, 'candidateId', 100)
      sendJson(res, 200, { candidate: await ctx.evolution.evaluate(candidateId) })
      return
    }
    if (url.pathname === '/api/evolution/promote' && method === 'POST') {
      requireCertifiedSource()
      const body = await readJsonBody(req)
      const candidateId = requireString(body, 'candidateId', 100)
      const candidate = ctx.evolution.promote(candidateId)
      sendJson(res, 200, { candidate, ontology: (await buildState(runtime)).ontology })
      return
    }
    if (url.pathname === '/api/evolution/rollback' && method === 'POST') {
      requireCertifiedSource()
      const body = await readJsonBody(req)
      const version = requireString(body, 'version', 20)
      if (!/^v\d+$/.test(version)) throw new HttpError(400, 'INVALID_VERSION', 'Version must look like v1.')
      const reason = optionalString(body, 'reason', 1000) ?? 'Rolled back from the workbench.'
      ctx.evolution.rollback(version, reason)
      sendJson(res, 200, { ontology: (await buildState(runtime)).ontology })
      return
    }
    if (url.pathname === '/api/evals/dev/run' && method === 'POST') {
      requireCertifiedSource()
      const current = requireCurrentOntology()
      if (runtime.cases.length === 0) {
        throw new HttpError(409, 'NO_DEV_CASES', '这个工作区还没有开发题，暂时不能运行开发集评测。')
      }
      const report = await runEval({
        body: toOntologyBody(current),
        cases: runtime.cases,
        source: ctx.source,
        planner: runtime.planner,
        now: now(),
      })
      const at = now()
      const historyEntry: EvalHistoryEntry = {
        id: `run-${randomUUID().slice(0, 10)}`,
        kind: 'dev',
        at,
        ontologyVersion: current.version,
        total: report.total,
        passed: report.passed,
        config: {
          planner: runtime.plannerInfo,
          ...(runtime.plannerInfo.promptVersion
            ? { promptVersion: runtime.plannerInfo.promptVersion }
            : {}),
          datasetHash: evalSetHash(runtime.cases),
          datasetLabel: 'workspace dev set',
        },
        report,
      }
      appendEvalHistory(ctx.ontology.workspaceDir, historyEntry)
      runtime.evalHistory.push(historyEntry)
      runtime.lastDevRun = { at, ontologyVersion: current.version, report }
      remember(runtime)
      sendJson(res, 200, { run: runtime.lastDevRun })
      return
    }
    if (url.pathname === '/api/evals/holdout/run' && method === 'POST') {
      requireCertifiedSource()
      const holdout = runtime.holdout
      if (!holdout) {
        throw new HttpError(
          503,
          'HOLDOUT_NOT_CONFIGURED',
          'No blind holdout file is configured for this server.',
        )
      }
      const current = requireCurrentOntology()
      const evaluation = await evaluateHoldout(holdout.set.cases, (question) => ctx.agent.ask(question))
      const run: HoldoutRunRecord = {
        at: now(),
        ontologyVersion: current.version,
        name: holdout.set.name,
        version: holdout.set.version,
        sha256: holdout.sha256,
        scoringVersion: HOLDOUT_SCORING_VERSION,
        ...evaluation.summary,
      }
      const historyEntry: EvalHistoryEntry = {
        id: `run-${randomUUID().slice(0, 10)}`,
        kind: 'holdout',
        at: run.at,
        ontologyVersion: run.ontologyVersion,
        total: run.total,
        passed: run.passed,
        config: {
          planner: runtime.plannerInfo,
          ...(runtime.plannerInfo.promptVersion
            ? { promptVersion: runtime.plannerInfo.promptVersion }
            : {}),
          datasetHash: holdout.sha256,
          datasetLabel: `${run.name} v${run.version}`,
        },
        summary: {
          total: run.total,
          passed: run.passed,
          answerable: run.answerable,
          clarification: run.clarification,
          errors: run.errors,
          byCategory: run.byCategory,
        },
      }
      appendEvalHistory(ctx.ontology.workspaceDir, historyEntry)
      runtime.evalHistory.push(historyEntry)
      runtime.lastHoldoutRun = run
      new FileWorkspace(ctx.ontology.workspaceDir).appendLedger({
        type: 'holdout/evaluated',
        ...run,
      })
      remember(runtime)
      sendJson(res, 200, { run })
      return
    }
    if (url.pathname === '/api/evals/holdout/bind' && method === 'POST') {
      const body = await readJsonBody(req, 8_000_000)
      const dataBase64 = requireString(body, 'dataBase64', 6_000_000)
      const updated = await workspaces.bindHoldout({ dataBase64 })
      const holdout = updated.holdout
      if (!holdout) throw new Error('Holdout binding did not produce a holdout.')
      sendJson(res, 200, {
        holdout: {
          configured: true,
          name: holdout.set.name,
          version: holdout.set.version,
          caseCount: holdout.set.cases.length,
          sha256: holdout.sha256,
        },
      })
      return
    }
    if (url.pathname === '/api/dev/cases' && method === 'GET') {
      sendJson(res, 200, { cases: runtime.cases })
      return
    }
    if (url.pathname === '/api/dev/cases' && method === 'POST') {
      const body = await readJsonBody(req)
      const updated = await workspaces.addDevCase(body)
      sendJson(res, 200, { cases: updated.cases })
      return
    }
    if (url.pathname === '/api/dev/cases/delete' && method === 'POST') {
      const body = await readJsonBody(req)
      const caseId = requireString(body, 'caseId', 120)
      const updated = await workspaces.removeDevCase(caseId)
      sendJson(res, 200, { cases: updated.cases })
      return
    }
    if (url.pathname === '/api/failures' && method === 'POST') {
      const body = await readJsonBody(req)
      const question = requireString(body, 'question', 2000)
      const updated = await workspaces.recordFailure({
        question,
        status: 'wrong-answer',
        ontologyVersion: ctx.ontology.current?.version,
      })
      sendJson(res, 200, { failures: updated.failures })
      return
    }
    if (url.pathname === '/api/failures/dismiss' && method === 'POST') {
      const body = await readJsonBody(req)
      const failureId = requireString(body, 'failureId', 120)
      const updated = await workspaces.dismissFailure(failureId)
      sendJson(res, 200, { failures: updated.failures })
      return
    }
    if (url.pathname === '/api/schema/recertify' && method === 'POST') {
      const body = await readJsonBody(req)
      const note = optionalString(body, 'note', 500) ?? ''
      await workspaces.recertifySchema(note)
      const state = await buildState(runtime)
      sendJson(res, 200, { schemaHealth: state.schemaHealth })
      return
    }
    if (url.pathname === '/api/schema/redraft' && method === 'POST') {
      await workspaces.redraftFromSource()
      const state = await buildState(runtime)
      sendJson(res, 200, { draft: state.onboarding, schemaHealth: state.schemaHealth })
      return
    }
    if (url.pathname === '/api/failures/propose' && method === 'POST') {
      requireCertifiedSource()
      const body = await readJsonBody(req)
      const failureId = requireString(body, 'failureId', 120)
      const candidate = await workspaces.proposeFailure(failureId)
      sendJson(res, 200, { candidate })
      return
    }
    if (url.pathname === '/api/failures/preview' && method === 'POST') {
      const body = await readJsonBody(req)
      const failureId = requireString(body, 'failureId', 120)
      const preview = await workspaces.previewFailureSolution(failureId)
      sendJson(res, 200, { preview })
      return
    }
    if (url.pathname === '/api/workspaces' && method === 'GET') {
      sendJson(res, 200, { workspaces: await workspaces.list() })
      return
    }
    if (url.pathname === '/api/workspaces' && method === 'POST') {
      const body = await readJsonBody(req, 16_000_000)
      const name = requireString(body, 'name', 60)
      const fileName = requireString(body, 'fileName', 200)
      const dataBase64 = requireString(body, 'dataBase64', 16_000_000)
      if (!/^[A-Za-z0-9+/=\s]+$/.test(dataBase64)) {
        throw new HttpError(400, 'INVALID_FILE', 'dataBase64 must be base64 text.')
      }
      const created = await workspaces.createFromSqlite({
        name,
        fileName,
        bytes: Buffer.from(dataBase64, 'base64'),
      })
      sendJson(res, 200, {
        workspace: { id: created.id, name: created.name, sourceLabel: created.sourceLabel },
        hasDraft: created.draft !== null,
      })
      return
    }
    if (url.pathname === '/api/workspaces/activate' && method === 'POST') {
      const body = await readJsonBody(req)
      const workspaceId = requireString(body, 'workspaceId', 80)
      const activated = await workspaces.activate(workspaceId)
      sendJson(res, 200, {
        workspace: { id: activated.id, name: activated.name, sourceLabel: activated.sourceLabel },
      })
      return
    }
    if (url.pathname === '/api/workspaces/delete' && method === 'POST') {
      const body = await readJsonBody(req)
      const workspaceId = requireString(body, 'workspaceId', 80)
      const remaining = await workspaces.deleteWorkspace(workspaceId)
      sendJson(res, 200, {
        workspace: { id: remaining.id, name: remaining.name, sourceLabel: remaining.sourceLabel },
      })
      return
    }
    if (url.pathname === '/api/onboarding/draft' && method === 'POST') {
      const body = await readJsonBody(req)
      const target = parseDraftTarget(body)
      const patch = parseDraftPatch(body)
      const updated = await workspaces.updateDraft(target, patch)
      sendJson(res, 200, { draft: updated.draft })
      return
    }
    if (url.pathname === '/api/onboarding/publish' && method === 'POST') {
      const published = await workspaces.publishDraft()
      sendJson(res, 200, { ontology: (await buildState(published)).ontology })
      return
    }
    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `No API route for ${method} ${url.pathname}.` } })
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${bindHost}`)
    void (async () => {
      if (url.pathname.startsWith('/api/')) {
        assertLocalJsonMutation(req)
        await handleApi(req, res, url)
        return
      }
      if ((req.method ?? 'GET') === 'GET') {
        if (!staticDir) {
          sendText(res, 503, 'The web UI is not built. Run pnpm web:build and start the server again.')
          return
        }
        serveStatic(res, url.pathname, staticDir)
        return
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'This method is not allowed.')
    })().catch((error: unknown) => {
      if (!options.quiet) {
        const code = error instanceof HttpError || error instanceof EvolutionError || error instanceof OntologyMutationError
          ? `${error.name}: ${error.message}`
          : error instanceof Error
            ? error.stack ?? error.message
            : String(error)
        console.error(`[platform] ${req.method} ${url.pathname}: ${code}`)
      }
      errorResponse(res, error)
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(requestedPort, bindHost, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : requestedPort
  return {
    server,
    host: bindHost,
    port,
    url: `http://${bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost}:${port}`,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error) rejectClose(error)
          else resolveClose()
        })
        server.closeIdleConnections()
      }),
  }
}
