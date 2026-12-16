import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { EvalCase, EvalReport, CandidateRecord, OntologyMutation } from '../domain/evolution.ts'
import type { HoldoutRunRecord, LoadedHoldout } from '../domain/holdout.ts'
import { HOLDOUT_SCORING_VERSION } from '../domain/holdout.ts'
import { toOntologyBody, type Ontology } from '../domain/ontology.ts'
import type { Planner } from '../domain/query.ts'
import { runEval } from '../engine/evaluate.ts'
import { OntologyMutationError } from '../engine/mutations.ts'
import { LexicalPlanner } from '../engine/lexical-planner.ts'
import { evaluateHoldout } from '../engine/holdout.ts'
import { FileWorkspace } from '../engine/workspace.ts'
import { EvolutionError } from '../kernel/services.ts'

export interface PlannerInfo {
  label: string
  model?: string
  grounding?: string
  thinking?: string
}

export interface RecentAsk {
  at: string
  question: string
  status: 'answered' | 'needs-clarification' | 'error'
  code?: string
  latencyMs: number
  ontologyVersion?: string
}

export interface DevRun {
  at: string
  ontologyVersion: string
  report: EvalReport
}

export interface PlatformServerOptions {
  host?: string
  port?: number
  staticDir?: string
  cases?: EvalCase[]
  /** Use the same planner instance that was passed to the kernel for this to be comparable. */
  planner?: Planner
  plannerInfo?: PlannerInfo
  now?: () => string
  workspaceName?: string
  sourceLabel?: string
  suggestions?: string[]
  quiet?: boolean
  holdout?: LoadedHoldout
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

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > 1_000_000) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body is larger than 1 MB.')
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

function parseMutation(body: Record<string, unknown>): OntologyMutation {
  const raw = body.mutation
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HttpError(400, 'INVALID_MUTATION', 'mutation must be an object.')
  }
  const mutation = raw as Record<string, unknown>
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
  console.error(error)
  if (!res.headersSent) {
    sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Internal server error.' } })
  } else {
    res.end()
  }
}

export async function startPlatformServer(
  ctx: Context,
  options: PlatformServerOptions = {},
): Promise<RunningPlatformServer> {
  const host = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? 4320
  const staticDir = options.staticDir
  const cases = options.cases ?? []
  const planner = options.planner ?? new LexicalPlanner()
  const now = options.now ?? (() => new Date().toISOString())
  const recentAsks: RecentAsk[] = []
  let lastDevRun: DevRun | null = null
  const holdout = options.holdout
  let lastHoldoutRun: HoldoutRunRecord | null = null

  function buildState() {
    const current = ctx.ontology.current
    return {
      workspace: {
        name: options.workspaceName ?? 'Local workspace',
        sourceLabel: options.sourceLabel ?? ctx.source.sourceId,
      },
      planner: options.plannerInfo ?? { label: 'Lexical (offline)' },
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
        cases: cases.map((testCase) => ({
          id: testCase.id,
          question: testCase.question,
          expected: testCase.expected,
        })),
        lastRun: lastDevRun,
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
        lastRun: lastHoldoutRun,
      },
      recentAsks,
      suggestions: options.suggestions ?? [],
    }
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET'
    if (url.pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, service: 'ontoagent-platform', startedAt: now() })
      return
    }
    if (url.pathname === '/api/state' && method === 'GET') {
      sendJson(res, 200, buildState())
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
      const result = await ctx.agent.ask(question)
      recentAsks.unshift({
        at: now(),
        question,
        status: result.status,
        ...(result.status === 'answered' ? { ontologyVersion: result.ontologyVersion } : { code: result.code }),
        latencyMs: result.latencyMs,
      })
      recentAsks.splice(8)
      sendJson(res, 200, result)
      return
    }
    if (url.pathname === '/api/evolution/propose' && method === 'POST') {
      const body = await readJsonBody(req)
      const mutation = parseMutation(body)
      const reason = optionalString(body, 'reason', 2000) ?? 'Proposed in the workbench.'
      const evidence = optionalStringArray(body, 'evidence') ?? []
      sendJson(res, 200, { candidate: ctx.evolution.propose(mutation, { reason, evidence }) })
      return
    }
    if (url.pathname === '/api/evolution/evaluate' && method === 'POST') {
      const body = await readJsonBody(req)
      const candidateId = requireString(body, 'candidateId', 100)
      sendJson(res, 200, { candidate: await ctx.evolution.evaluate(candidateId) })
      return
    }
    if (url.pathname === '/api/evolution/promote' && method === 'POST') {
      const body = await readJsonBody(req)
      const candidateId = requireString(body, 'candidateId', 100)
      const candidate = ctx.evolution.promote(candidateId)
      sendJson(res, 200, { candidate, ontology: buildState().ontology })
      return
    }
    if (url.pathname === '/api/evolution/rollback' && method === 'POST') {
      const body = await readJsonBody(req)
      const version = requireString(body, 'version', 20)
      if (!/^v\d+$/.test(version)) throw new HttpError(400, 'INVALID_VERSION', 'Version must look like v1.')
      const reason = optionalString(body, 'reason', 1000) ?? 'Rolled back from the workbench.'
      ctx.evolution.rollback(version, reason)
      sendJson(res, 200, { ontology: buildState().ontology })
      return
    }
    if (url.pathname === '/api/evals/dev/run' && method === 'POST') {
      const current = ctx.ontology.requireCurrent()
      const report = await runEval({
        body: toOntologyBody(current),
        cases,
        source: ctx.source,
        planner,
        now: now(),
      })
      lastDevRun = {
        at: now(),
        ontologyVersion: current.version,
        report,
      }
      sendJson(res, 200, { run: lastDevRun })
      return
    }
    if (url.pathname === '/api/evals/holdout/run' && method === 'POST') {
      if (!holdout) {
        throw new HttpError(
          503,
          'HOLDOUT_NOT_CONFIGURED',
          'No blind holdout file is configured for this server.',
        )
      }
      const current = ctx.ontology.requireCurrent()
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
      lastHoldoutRun = run
      new FileWorkspace(ctx.ontology.workspaceDir).appendLedger({
        type: 'holdout/evaluated',
        ...run,
      })
      sendJson(res, 200, { run })
      return
    }
    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `No API route for ${method} ${url.pathname}.` } })
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}`)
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
    server.listen(requestedPort, host, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : requestedPort
  return {
    server,
    host,
    port,
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`,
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
