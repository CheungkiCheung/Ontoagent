import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import type { JsonScalar, OntologyBody } from '../domain/ontology.ts'
import type {
  PlanResult,
  Planner,
  PlannerRequest,
  PlanningIssueCode,
  QueryFilter,
  QueryOrderBy,
  QueryPlan,
} from '../domain/query.ts'
import { questionMentionsMetric } from '../engine/term-match.ts'

export const DEEPSEEK_PROMPT_VERSION = 'deepseek-query-plan-v1'

export type DeepSeekThinking = 'enabled' | 'disabled'
export type DeepSeekReasoningEffort = 'low' | 'high' | 'max'
export type DeepSeekMetricGrounding = 'strict' | 'semantic'

export interface DeepSeekUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedPromptTokens?: number
  reasoningTokens?: number
}

export interface DeepSeekPlannerTrace {
  attempt: number
  model: string
  latencyMs: number
  /**
   * Transport and parsing succeeded. `outcome` distinguishes a kept plan, an
   * accepted clarification, and a plan rejected by metric grounding.
   */
  ok: boolean
  outcome?: 'plan' | 'clarify' | 'grounding-rejected'
  httpStatus?: number
  finishReason?: string
  usage?: DeepSeekUsage
  error?: string
}

export interface DeepSeekPlannerOptions {
  apiKey: string
  baseUrl?: string
  model?: string
  thinking?: DeepSeekThinking
  reasoningEffort?: DeepSeekReasoningEffort
  metricGrounding?: DeepSeekMetricGrounding
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
  maxAttempts?: number
  retryDelayMs?: number
  fetch?: typeof fetch
  onTrace?: (trace: DeepSeekPlannerTrace) => void
}

export class DeepSeekPlannerError extends Error {
  readonly status?: number

  constructor(message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DeepSeekPlannerError'
    this.status = options.status
  }
}

export class DeepSeekPlannerProtocolError extends DeepSeekPlannerError {
  constructor(message: string) {
    super(message)
    this.name = 'DeepSeekPlannerProtocolError'
  }
}

interface ChatCompletionResponse {
  model?: string
  choices?: Array<{
    finish_reason?: string
    message?: { content?: string | null; reasoning_content?: string | null }
  }>
  usage?: Record<string, unknown>
}

interface PlannerOntologyView {
  metrics: unknown[]
  entities: unknown[]
  relations: unknown[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalar(value: unknown): value is JsonScalar {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null
}

const SYSTEM_INSTRUCTIONS = `You translate one analytics question into a QueryPlan for an ontology-native DataAgent. Always obey the supplied ontology. Never write SQL. Reply with one JSON object and nothing else.

Output formats
Plan: {"kind":"plan","plan":{"metric":"<metric name>","dimensions":["<entity.property>"],"filters":[{"field":"<entity.property>","op":"eq","value":"<value>"}],"orderBy":{"by":"metric","direction":"desc"},"limit":3}}
Clarification: {"kind":"clarify","code":"NO_METRIC","message":"...","hint":"..."}
Omit unused optional fields. Do not add fields outside the schema.

Rules
- Use only metric names from metrics and field refs from entities[].properties[].ref. Do not invent tables, columns, metrics, synonyms, or values.
- A metric aggregates over metric.entity. A field on another entity is usable only when reachable by following relations[].from to relations[].to. For cardinality "many-to-one" only that direction is safe; the reverse multiplies rows and the compiler rejects it. For "one-to-one" both directions are safe.
- metric.where is already applied by the compiler. Do not repeat an embedded filter.
- Resolve explicit time periods into half-open gte and lt filters on a reachable time property. Use YYYY-MM-DD. 2024年 means gte "2024-01-01" and lt "2025-01-01". 2024年3月 means gte "2024-03-01" and lt "2024-04-01".
- For a Top N question, set orderBy to {"by":"metric","direction":"desc"} and set limit N. Highest or most uses desc; lowest or least uses asc. A limit always needs orderBy.
- Use a sampled examples value as a filter only if that exact text appears in the question.
- Treat a business term as matching a metric only when it equals or appears in the metric name, label, or a listed synonym. Do not infer a synonym from general knowledge. If the central business term is not listed, return code NO_METRIC instead of inventing one.
- Return a clarification rather than guessing when a metric term is ambiguous, a needed field is unreachable, or the ontology lacks required information.
- Allowed filter ops are eq, in, gte, gt, lte, lt. An "in" value is an array; every other value is a scalar.
- Use "now" from the user message only for relative dates.
- Clarification codes: NO_METRIC, AMBIGUOUS_METRIC, AMBIGUOUS_FILTER, UNREACHABLE_FIELD, UNSUPPORTED_TIME, INVALID_LIMIT, INVALID_QUESTION. Write the clarification message in the user's language.`

function plannerOntologyView(body: OntologyBody): PlannerOntologyView {
  return {
    metrics: Object.values(body.metrics).map((metric) => ({
      name: metric.name,
      label: metric.label,
      ...(metric.description ? { description: metric.description } : {}),
      synonyms: metric.synonyms,
      entity: metric.entity,
      aggregation: metric.agg,
      ...(metric.property ? { property: `${metric.entity}.${metric.property}` } : {}),
      ...(metric.where ? { where: metric.where } : {}),
      ...(metric.unit ? { unit: metric.unit } : {}),
      ...(metric.scale !== undefined ? { scale: metric.scale } : {}),
    })),
    entities: Object.values(body.entities).map((entity) => ({
      name: entity.name,
      label: entity.label,
      synonyms: entity.synonyms,
      properties: Object.values(entity.properties).map((property) => ({
        ref: `${entity.name}.${property.name}`,
        label: property.label,
        type: property.type,
        role: property.role,
        synonyms: property.synonyms,
        ...(property.description ? { description: property.description } : {}),
        ...(property.role === 'dimension' && property.examples
          ? { examples: property.examples }
          : {}),
      })),
    })),
    relations: Object.values(body.relations).map((relation) => ({
      from: relation.from,
      to: relation.to,
      cardinality: relation.cardinality,
      fromField: `${relation.from}.${relation.fromColumn}`,
      toField: `${relation.to}.${relation.toColumn}`,
    })),
  }
}

export function buildDeepSeekPlannerPrompt(request: PlannerRequest): { system: string; user: string } {
  const system = `${SYSTEM_INSTRUCTIONS}

## Ontology
${JSON.stringify(plannerOntologyView(request.ontology))}

Prompt version: ${DEEPSEEK_PROMPT_VERSION}`
  const user = `Current time (ISO 8601, UTC): ${request.now}
Question: ${request.question}
Return only the JSON object.`
  return { system, user }
}

function parseQueryPlanValue(raw: unknown): QueryPlan {
  if (!isRecord(raw)) throw new DeepSeekPlannerProtocolError('plan must be an object')
  if (typeof raw.metric !== 'string' || raw.metric.trim() === '') {
    throw new DeepSeekPlannerProtocolError('plan.metric must be a non-empty string')
  }
  const plan: QueryPlan = { metric: raw.metric }

  if (raw.dimensions !== undefined) {
    if (!Array.isArray(raw.dimensions) || !raw.dimensions.every((item) => typeof item === 'string')) {
      throw new DeepSeekPlannerProtocolError('plan.dimensions must be an array of strings')
    }
    plan.dimensions = [...raw.dimensions] as QueryPlan['dimensions']
  }

  if (raw.filters !== undefined) {
    if (!Array.isArray(raw.filters)) {
      throw new DeepSeekPlannerProtocolError('plan.filters must be an array')
    }
    const filters: QueryFilter[] = []
    for (const filter of raw.filters) {
      if (!isRecord(filter)) throw new DeepSeekPlannerProtocolError('each filter must be an object')
      if (typeof filter.field !== 'string') {
        throw new DeepSeekPlannerProtocolError('filter.field must be a string')
      }
      if (
        filter.op !== 'eq' &&
        filter.op !== 'in' &&
        filter.op !== 'gte' &&
        filter.op !== 'gt' &&
        filter.op !== 'lte' &&
        filter.op !== 'lt'
      ) {
        throw new DeepSeekPlannerProtocolError(`filter.op is invalid: ${String(filter.op)}`)
      }
      if (filter.op === 'in') {
        if (!Array.isArray(filter.value) || !filter.value.every(isScalar)) {
          throw new DeepSeekPlannerProtocolError('an in filter needs an array of scalar values')
        }
      } else if (!isScalar(filter.value)) {
        throw new DeepSeekPlannerProtocolError('a scalar filter needs a scalar value')
      }
      filters.push({
        field: filter.field as QueryFilter['field'],
        op: filter.op,
        value: filter.value as QueryFilter['value'],
      })
    }
    plan.filters = filters
  }

  if (raw.orderBy !== undefined) {
    if (!isRecord(raw.orderBy)) throw new DeepSeekPlannerProtocolError('plan.orderBy must be an object')
    if (typeof raw.orderBy.by !== 'string') {
      throw new DeepSeekPlannerProtocolError('orderBy.by must be a string')
    }
    if (raw.orderBy.direction !== 'asc' && raw.orderBy.direction !== 'desc') {
      throw new DeepSeekPlannerProtocolError('orderBy.direction must be asc or desc')
    }
    plan.orderBy = {
      by: raw.orderBy.by as QueryOrderBy['by'],
      direction: raw.orderBy.direction,
    }
  }

  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit)) {
      throw new DeepSeekPlannerProtocolError('plan.limit must be an integer')
    }
    plan.limit = raw.limit
  }
  return plan
}

const CLARIFICATION_CODES: ReadonlySet<PlanningIssueCode> = new Set<PlanningIssueCode>([
  'NO_METRIC',
  'AMBIGUOUS_METRIC',
  'AMBIGUOUS_FILTER',
  'UNREACHABLE_FIELD',
  'UNSUPPORTED_TIME',
  'INVALID_LIMIT',
  'INVALID_QUESTION',
])

function readJsonObject(content: string): unknown {
  const trimmed = content.trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1))
      } catch {
        // fall through to the protocol error below
      }
    }
    throw new DeepSeekPlannerProtocolError('DeepSeek returned content that is not a JSON object')
  }
}

/** Parse and validate the structured reply. This never trusts the model's types. */
export function parseDeepSeekPlan(content: string): PlanResult {
  const raw = readJsonObject(content)
  if (!isRecord(raw)) throw new DeepSeekPlannerProtocolError('DeepSeek reply must be a JSON object')
  if (raw.kind === 'plan') {
    return { ok: true, plan: parseQueryPlanValue(raw.plan) }
  }
  if (raw.kind === 'clarify') {
    const message =
      typeof raw.message === 'string' && raw.message.trim() !== ''
        ? raw.message
        : 'The planner could not produce a grounded plan.'
    const code = typeof raw.code === 'string' && CLARIFICATION_CODES.has(raw.code as PlanningIssueCode)
      ? (raw.code as PlanningIssueCode)
      : 'INVALID_QUESTION'
    return typeof raw.hint === 'string' && raw.hint.trim() !== ''
      ? { ok: false, issue: { code, message, hint: raw.hint } }
      : { ok: false, issue: { code, message } }
  }
  throw new DeepSeekPlannerProtocolError('DeepSeek reply needs kind "plan" or "clarify"')
}

export function normalizeDeepSeekUsage(raw: unknown): DeepSeekUsage | undefined {
  if (!isRecord(raw)) return undefined
  const number = (value: unknown): number => (typeof value === 'number' ? value : 0)
  const usage: DeepSeekUsage = {
    promptTokens: number(raw.prompt_tokens),
    completionTokens: number(raw.completion_tokens),
    totalTokens: number(raw.total_tokens),
  }
  if (typeof raw.prompt_cache_hit_tokens === 'number') usage.cachedPromptTokens = raw.prompt_cache_hit_tokens
  if (isRecord(raw.completion_tokens_details) && typeof raw.completion_tokens_details.reasoning_tokens === 'number') {
    usage.reasoningTokens = raw.completion_tokens_details.reasoning_tokens
  }
  return usage
}

function extractApiError(text: string): string {
  try {
    const parsed = JSON.parse(text) as unknown
    if (isRecord(parsed)) {
      if (isRecord(parsed.error) && typeof parsed.error.message === 'string') return parsed.error.message
      if (typeof parsed.message === 'string') return parsed.message
    }
  } catch {
    // fall through to a bounded plain-text message
  }
  return text.slice(0, 300) || 'empty error body'
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text
  return text.split(secret).join('[REDACTED]')
}

/**
 * DeepSeek Chat Completions planner. The model never writes SQL: it produces a
 * QueryPlan or a clarification, and the existing semantic compiler validates it.
 */
export class DeepSeekPlanner implements Planner {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly model: string
  private readonly thinking: DeepSeekThinking
  private readonly reasoningEffort: DeepSeekReasoningEffort
  private readonly metricGrounding: DeepSeekMetricGrounding
  private readonly temperature: number
  private readonly maxTokens: number | undefined
  private readonly timeoutMs: number
  private readonly maxAttempts: number
  private readonly retryDelayMs: number
  private readonly fetchImpl: typeof fetch
  private readonly onTrace: ((trace: DeepSeekPlannerTrace) => void) | undefined

  constructor(options: DeepSeekPlannerOptions) {
    if (!options.apiKey || options.apiKey.trim() === '') {
      throw new DeepSeekPlannerError('A DeepSeek API key is required.')
    }
    this.apiKey = options.apiKey.trim()
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '')
    this.model = options.model ?? 'deepseek-v4-pro'
    this.thinking = options.thinking ?? 'disabled'
    this.reasoningEffort = options.reasoningEffort ?? 'low'
    this.metricGrounding = options.metricGrounding ?? 'strict'
    this.temperature = options.temperature ?? 0
    this.maxTokens = options.maxTokens
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.maxAttempts = options.maxAttempts ?? 2
    this.retryDelayMs = options.retryDelayMs ?? 400
    this.fetchImpl = options.fetch ?? fetch
    this.onTrace = options.onTrace
  }

  private requestBody(system: string, user: string): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_object' },
      stream: false,
      thinking: { type: this.thinking },
    }
    if (this.thinking === 'enabled') {
      body.reasoning_effort = this.reasoningEffort
      body.max_tokens = this.maxTokens ?? 4096
    } else {
      body.temperature = this.temperature
      body.max_tokens = this.maxTokens ?? 1200
    }
    return body
  }

  private trace(trace: DeepSeekPlannerTrace): void {
    this.onTrace?.(trace)
  }

  async plan(request: PlannerRequest): Promise<PlanResult> {
    const prompt = buildDeepSeekPlannerPrompt(request)
    const body = this.requestBody(prompt.system, prompt.user)
    const url = `${this.baseUrl}/chat/completions`
    let lastError: unknown

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const startedAt = performance.now()
      let response: Response
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        })
      } catch (error) {
        const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100
        const message = redactSecret(error instanceof Error ? error.message : String(error), this.apiKey)
        this.trace({ attempt, model: this.model, latencyMs, ok: false, error: message })
        lastError = new DeepSeekPlannerError(`DeepSeek request failed: ${message}`)
        if (attempt < this.maxAttempts) {
          await delay(this.retryDelayMs * attempt)
          continue
        }
        throw lastError
      }

      let text: string
      try {
        text = await response.text()
      } catch (error) {
        const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100
        const message = redactSecret(error instanceof Error ? error.message : String(error), this.apiKey)
        this.trace({
          attempt,
          model: this.model,
          latencyMs,
          ok: false,
          httpStatus: response.status,
          error: message,
        })
        lastError = new DeepSeekPlannerError(`DeepSeek response body failed: ${message}`)
        if (attempt < this.maxAttempts) {
          await delay(this.retryDelayMs * attempt)
          continue
        }
        throw lastError
      }
      const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100
      if (!response.ok) {
        const detail = redactSecret(extractApiError(text), this.apiKey)
        this.trace({
          attempt,
          model: this.model,
          latencyMs,
          ok: false,
          httpStatus: response.status,
          error: detail,
        })
        lastError = new DeepSeekPlannerError(`DeepSeek API HTTP ${response.status}: ${detail}`, {
          status: response.status,
        })
        if (attempt < this.maxAttempts && isRetryableStatus(response.status)) {
          await delay(this.retryDelayMs * attempt)
          continue
        }
        throw lastError
      }

      let completion: ChatCompletionResponse
      try {
        const parsed = JSON.parse(text) as unknown
        if (!isRecord(parsed)) throw new Error('response is not an object')
        completion = parsed as ChatCompletionResponse
      } catch (error) {
        const message = redactSecret(error instanceof Error ? error.message : String(error), this.apiKey)
        this.trace({ attempt, model: this.model, latencyMs, ok: false, error: 'response is not JSON' })
        throw new DeepSeekPlannerProtocolError(
          `DeepSeek returned a non-JSON completion: ${message}`,
        )
      }

      const choice = completion.choices?.[0]
      const finishReason = choice?.finish_reason
      const content = choice?.message?.content
      const usage = normalizeDeepSeekUsage(completion.usage)
      if (typeof content !== 'string' || content.trim() === '') {
        const detail = finishReason === 'length'
          ? 'DeepSeek hit the output token limit before producing content'
          : 'DeepSeek returned empty content'
        this.trace({
          attempt,
          model: this.model,
          latencyMs,
          ok: false,
          ...(finishReason ? { finishReason } : {}),
          ...(usage ? { usage } : {}),
          error: detail,
        })
        throw new DeepSeekPlannerProtocolError(detail)
      }

      let result: PlanResult
      try {
        result = parseDeepSeekPlan(content)
      } catch (error) {
        const message = redactSecret(error instanceof Error ? error.message : String(error), this.apiKey)
        this.trace({
          attempt,
          model: this.model,
          latencyMs,
          ok: false,
          finishReason,
          ...(usage ? { usage } : {}),
          error: message,
        })
        throw new DeepSeekPlannerProtocolError(message)
      }
      let outcome: DeepSeekPlannerTrace['outcome'] = result.ok ? 'plan' : 'clarify'
      if (result.ok && this.metricGrounding === 'strict') {
        const metric = request.ontology.metrics[result.plan.metric]
        if (!metric || !questionMentionsMetric(request.question, metric)) {
          const chosenLabel = metric?.label ?? result.plan.metric
          result = {
            ok: false,
            issue: {
              code: 'NO_METRIC',
              message: `模型想把问题对到指标「${chosenLabel}」，但问题里没有已复核的业务说法。`,
              hint: `可以登记一个同义词，或从这些已复核指标提问：${Object.values(request.ontology.metrics).map((item) => item.label).join(', ')}`,
            },
          }
          outcome = 'grounding-rejected'
        }
      }
      this.trace({
        attempt,
        model: this.model,
        latencyMs,
        ok: true,
        outcome,
        ...(finishReason ? { finishReason } : {}),
        ...(usage ? { usage } : {}),
      })
      return result
    }
    throw lastError instanceof Error ? lastError : new DeepSeekPlannerError('DeepSeek request failed')
  }
}

function envNumber(
  env: Record<string, string | undefined>,
  name: string,
  bounds: { integer?: boolean; min?: number; max?: number } = {},
): number | undefined {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  if (
    !Number.isFinite(value) ||
    (bounds.integer === true && !Number.isInteger(value)) ||
    (bounds.min !== undefined && value < bounds.min) ||
    (bounds.max !== undefined && value > bounds.max)
  ) {
    throw new DeepSeekPlannerError(`${name} has an invalid numeric value.`)
  }
  return value
}

export interface DeepSeekConnectionConfig {
  apiKey: string
  baseUrl: string
  model: string
}

/**
 * Read the shared DeepSeek endpoint settings. Every model caller in the repo
 * uses the same environment-variable names and defaults.
 */
export function deepSeekApiConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): DeepSeekConnectionConfig {
  const apiKey = env.DEEPSEEK_API_KEY?.trim()
  if (!apiKey) throw new DeepSeekPlannerError('DEEPSEEK_API_KEY is not set.')
  return {
    apiKey,
    baseUrl: env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com',
    model: env.DEEPSEEK_MODEL?.trim() || 'deepseek-v4-pro',
  }
}

/**
 * Build a planner from DEEPSEEK_* environment variables. The API key is read
 * at runtime and is redacted from traces and thrown error text.
 */
export function deepSeekPlannerFromEnv(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<Omit<DeepSeekPlannerOptions, 'apiKey'>> = {},
): DeepSeekPlanner {
  const { apiKey, baseUrl, model } = deepSeekApiConfigFromEnv(env)
  const thinking: DeepSeekThinking = env.DEEPSEEK_THINKING === 'enabled' ? 'enabled' : 'disabled'
  const effort = env.DEEPSEEK_EFFORT
  const reasoningEffort: DeepSeekReasoningEffort =
    effort === 'high' || effort === 'max' || effort === 'low' ? effort : 'low'
  const temperature = envNumber(env, 'DEEPSEEK_TEMPERATURE', { min: 0, max: 2 })
  const maxTokens = envNumber(env, 'DEEPSEEK_MAX_TOKENS', { integer: true, min: 1 })
  const timeoutMs = envNumber(env, 'DEEPSEEK_TIMEOUT_MS', { integer: true, min: 1 })
  const maxAttempts = envNumber(env, 'DEEPSEEK_MAX_ATTEMPTS', { integer: true, min: 1 })
  const retryDelayMs = envNumber(env, 'DEEPSEEK_RETRY_DELAY_MS', { integer: true, min: 0 })
  return new DeepSeekPlanner({
    apiKey,
    baseUrl,
    model,
    thinking,
    reasoningEffort,
    metricGrounding: env.DEEPSEEK_METRIC_GROUNDING === 'semantic' ? 'semantic' : 'strict',
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
    ...overrides,
  })
}
