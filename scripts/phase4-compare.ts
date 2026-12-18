import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEEPSEEK_PROMPT_VERSION,
  deepSeekApiConfigFromEnv,
  deepSeekPlannerFromEnv,
  type DeepSeekPlannerTrace,
} from '../src/adapters/deepseek-planner.ts'
import { toOntologyBody } from '../src/domain/ontology.ts'
import { sha256, stableStringify } from '../src/engine/digest.ts'
import {
  BASELINE_MAX_ATTEMPTS,
  BASELINE_MAX_TOKENS,
  BASELINE_PROMPT_VERSION,
  BASELINE_RESULT_ROW_LIMIT,
  BASELINE_TIMEOUT_MS,
  schemaBaselineFromEnv,
  type SchemaBaselineAnswer,
  type SchemaBaselineErrorCode,
  type SchemaBaselineExecution,
  type SchemaBaselineUsage,
  type SchemaBaseline,
} from '../src/eval/schema-baseline.ts'
import {
  EXPLORATION_MAX_MODEL_TURNS,
  EXPLORATION_MAX_QUERIES,
  EXPLORATION_RESULT_PREVIEW_ROWS,
  SCHEMA_EXPLORATION_PROMPT_VERSION,
  SchemaExplorationBaseline,
  schemaExplorationBaselineFromEnv,
} from '../src/eval/schema-exploration-baseline.ts'
import {
  emptyPhase4Usage,
  parsePhase4QuestionSet,
  runPhase4Comparison,
  type Phase4ArmResponse,
  type Phase4ArmRunner,
  type Phase4Summary,
  type Phase4Usage,
} from '../src/eval/phase4-runner.ts'
import type { PlannerInfo } from '../src/platform/types.ts'
import { WorkspaceManager } from '../src/platform/workspaces.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RETRY_DELAY_MS = 400

interface CliOptions {
  split: 'dev' | 'holdout'
  questions?: string
  trials: number
  out: string
  data?: string
  allowAnyCount: boolean
  baseline: 'schema' | 'explore'
}

export function parseCli(argv: string[]): CliOptions {
  const values = new Map<string, string>()
  let allowAnyCount = false
  const valueOptions = new Set(['split', 'questions', 'trials', 'out', 'data', 'baseline'])
  for (let index = 0; index < argv.length; index++) {
    const raw = argv[index]!
    if (!raw.startsWith('--')) throw new Error(`Unexpected argument: ${raw}`)
    const equals = raw.indexOf('=')
    const name = equals >= 0 ? raw.slice(2, equals) : raw.slice(2)
    if (name === 'allow-any-count') {
      if (equals >= 0) throw new Error('--allow-any-count does not take a value.')
      if (allowAnyCount) throw new Error('Duplicate --allow-any-count.')
      allowAnyCount = true
      continue
    }
    if (!valueOptions.has(name)) throw new Error(`Unknown option: --${name}`)
    if (values.has(name)) throw new Error(`Duplicate option: --${name}`)
    let value: string | undefined
    if (equals >= 0) {
      value = raw.slice(equals + 1)
    } else {
      value = argv[++index]
      if (value === undefined) throw new Error(`--${name} needs a value.`)
    }
    if (value === '') throw new Error(`--${name} needs a non-empty value.`)
    values.set(name, value)
  }
  const splitRaw = values.get('split') ?? 'dev'
  if (splitRaw !== 'dev' && splitRaw !== 'holdout') {
    throw new Error('--split must be dev or holdout.')
  }
  const split: 'dev' | 'holdout' = splitRaw
  const trialsText = values.get('trials') ?? '2'
  const trials = Number(trialsText)
  if (!Number.isInteger(trials) || trials < 1) {
    throw new Error('--trials must be a positive integer.')
  }
  const out = values.get('out')
  if (!out) throw new Error('--out=<json> is required.')
  const questions = values.get('questions')
  const data = values.get('data')
  const baselineRaw = values.get('baseline') ?? 'schema'
  if (baselineRaw !== 'schema' && baselineRaw !== 'explore') {
    throw new Error('--baseline must be schema or explore.')
  }
  const baseline: 'schema' | 'explore' = baselineRaw
  return {
    split,
    ...(questions !== undefined ? { questions } : {}),
    trials,
    out,
    ...(data !== undefined ? { data } : {}),
    allowAnyCount,
    baseline,
  }
}

function usageFromTraces(traces: DeepSeekPlannerTrace[]): Phase4Usage {
  const usage = emptyPhase4Usage()
  for (const trace of traces) {
    if (!trace.usage) continue
    usage.promptTokens += trace.usage.promptTokens
    usage.completionTokens += trace.usage.completionTokens
    usage.totalTokens += trace.usage.totalTokens
    usage.cachedPromptTokens += trace.usage.cachedPromptTokens ?? 0
  }
  return usage
}

interface BaselineCallLike {
  parsedAnswer: SchemaBaselineAnswer | null
  execution: SchemaBaselineExecution | null
  attempts: number
  usage: SchemaBaselineUsage
  errorCode: SchemaBaselineErrorCode | null
}

function baselineUsage(usage: SchemaBaselineUsage): Phase4Usage {
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    cachedPromptTokens: usage.cachedPromptTokens,
  }
}

function baselineArmResponse(
  call: BaselineCallLike,
  options: { explorationQueries?: number; shortErrors?: boolean } = {},
): Phase4ArmResponse {
  const common = {
    attempts: call.attempts,
    usage: baselineUsage(call.usage),
    ...(options.explorationQueries !== undefined
      ? { explorationQueries: options.explorationQueries }
      : {}),
  }
  if (call.parsedAnswer === null) {
    return { kind: 'error', ...common, detail: call.errorCode ?? 'protocol' }
  }
  if (call.parsedAnswer.kind === 'clarification') {
    return { kind: 'clarification', ...common }
  }
  const execution = call.execution
  if (execution === null || !execution.validated) {
    return {
      kind: 'sql',
      executed: false,
      ...common,
      detail:
        options.shortErrors === true
          ? 'sql-rejected'
          : execution?.error !== undefined
            ? `sql-rejected: ${execution.error}`
            : 'sql-rejected',
      sql: call.parsedAnswer.sql,
    }
  }
  if (!execution.executed) {
    return {
      kind: 'sql',
      executed: false,
      ...common,
      detail: execution.errorCode === 'result-limit' ? 'sql-result-limit' : 'sql-execution-failed',
      sql: call.parsedAnswer.sql,
    }
  }
  return {
    kind: 'sql',
    executed: true,
    rows: execution.rows ?? [],
    ...common,
    sql: call.parsedAnswer.sql,
  }
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2))
  const envFile = join(REPO_ROOT, '.env.local')
  if (existsSync(envFile)) process.loadEnvFile(envFile)

  const questionsPath =
    options.questions !== undefined
      ? resolve(options.questions)
      : join(REPO_ROOT, '.ontoagent-private', 'phase4', `${options.split}.json`)
  const questionsText = readFileSync(questionsPath, 'utf8')
  const questionFileSha256 = sha256(questionsText)
  const questionSet = parsePhase4QuestionSet(questionsText, {
    allowAnyCount: options.allowAnyCount,
  })
  const dataDir = resolve(
    options.data ?? process.env.ONTOAGENT_DATA_DIR ?? join(REPO_ROOT, '.ontoagent', 'platform'),
  )

  // Treatment keeps the frozen deepseek-planner settings: strict grounding,
  // disabled thinking, temperature 0, 1200 output tokens, 60s, 2 attempts.
  // Both baselines use the same per-call budget; the exploration mode may make
  // additional bounded turns (at most 4 queries and 1 final response).
  const apiConfig = deepSeekApiConfigFromEnv(process.env)
  const model = apiConfig.model
  const traces: DeepSeekPlannerTrace[] = []
  const planner = deepSeekPlannerFromEnv(process.env, {
    model,
    baseUrl: apiConfig.baseUrl,
    thinking: 'disabled',
    reasoningEffort: 'low',
    metricGrounding: 'strict',
    temperature: 0,
    maxTokens: BASELINE_MAX_TOKENS,
    timeoutMs: BASELINE_TIMEOUT_MS,
    maxAttempts: BASELINE_MAX_ATTEMPTS,
    retryDelayMs: RETRY_DELAY_MS,
    onTrace: (trace) => traces.push(trace),
  })
  const plannerInfo: PlannerInfo = {
    label: 'DeepSeek',
    model,
    grounding: 'strict',
    thinking: 'disabled',
    promptVersion: DEEPSEEK_PROMPT_VERSION,
  }

  const manager = new WorkspaceManager({ dataDir, planner, plannerInfo })
  let baseline: SchemaBaseline | SchemaExplorationBaseline | undefined
  try {
    await manager.initialize()
    const runtime = manager.current()
    const ontology = runtime.ctx.ontology.requireCurrent()
    const ontologySha256 = sha256(stableStringify(toOntologyBody(ontology)))
    const snapshot = runtime.ctx.source.snapshot()
    const baselineOptions = {
      databasePath: runtime.ctx.source.databasePath,
      timeoutMs: BASELINE_TIMEOUT_MS,
      maxAttempts: BASELINE_MAX_ATTEMPTS,
      retryDelayMs: RETRY_DELAY_MS,
      maxTokens: BASELINE_MAX_TOKENS,
    }
    const schemaBaseline =
      options.baseline === 'schema'
        ? schemaBaselineFromEnv(process.env, baselineOptions)
        : undefined
    const explorationBaseline =
      options.baseline === 'explore'
        ? schemaExplorationBaselineFromEnv(process.env, baselineOptions)
        : undefined
    baseline = explorationBaseline ?? schemaBaseline
    if (baseline === undefined) throw new Error('Baseline client was not configured.')
    const sampleRows = baseline.sampleRows(snapshot)

    const treatment: Phase4ArmRunner = async ({ question }) => {
      const traceStart = traces.length
      const result = await runtime.ctx.agent.ask(question)
      const callTraces = traces.slice(traceStart)
      const usage = usageFromTraces(callTraces)
      const attempts = callTraces.at(-1)?.attempt ?? 0
      if (result.status === 'answered') {
        return {
          kind: 'sql',
          executed: true,
          rows: result.rows,
          status: result.status,
          ontologyVersion: result.ontologyVersion,
          attempts,
          usage,
          sql: result.sql,
        }
      }
      if (result.status === 'needs-clarification') {
        return {
          kind: 'clarification',
          status: result.status,
          ontologyVersion: ontology.version,
          attempts,
          usage,
          detail: result.code,
        }
      }
      return {
        kind: 'error',
        status: result.status,
        ontologyVersion: ontology.version,
        attempts,
        usage,
        detail: result.code,
      }
    }

    const baselineArm: Phase4ArmRunner = async ({ question }) => {
      if (explorationBaseline !== undefined) {
        const call = await explorationBaseline.call({ question, snapshot, sampleRows })
        return baselineArmResponse(call, {
          explorationQueries: call.explorationQueries,
          shortErrors: true,
        })
      }
      if (schemaBaseline === undefined) throw new Error('Baseline client was not configured.')
      const call = await schemaBaseline.call({ question, snapshot, sampleRows })
      return baselineArmResponse(call)
    }

    console.log(
      `phase4-compare split=${options.split} baseline=${options.baseline} model=${model} trials=${options.trials} cases=${questionSet.cases.length}`,
    )
    const comparison = await runPhase4Comparison({
      cases: questionSet.cases,
      trials: options.trials,
      treatment,
      baseline: baselineArm,
      includeSql: options.split === 'dev',
      onCall: (result) => {
        console.log(
          `t${result.trial} ${result.caseId} ${result.arm} ${result.outcome} ` +
            `${result.latencyMs}ms attempts=${result.attempts}`,
        )
      },
    })

    const answerableCases = questionSet.cases.filter(
      (item) => item.expectClarification !== true,
    ).length
    const report = {
      generatedAt: new Date().toISOString(),
      split: options.split,
      protocolVersion: 1,
      config: {
        model,
        temperature: 0,
        thinking: 'disabled',
        grounding: 'strict',
        trials: options.trials,
        plannerPromptVersion: DEEPSEEK_PROMPT_VERSION,
        baselineMode: options.baseline,
        baselinePromptVersion:
          options.baseline === 'explore'
            ? SCHEMA_EXPLORATION_PROMPT_VERSION
            : BASELINE_PROMPT_VERSION,
        ...(options.baseline === 'explore'
          ? {
              baselineExplorationBudget: {
                maxQueries: EXPLORATION_MAX_QUERIES,
                maxPreviewRows: EXPLORATION_RESULT_PREVIEW_ROWS,
                maxModelTurns: EXPLORATION_MAX_MODEL_TURNS,
              },
            }
          : {}),
        maxTokens: BASELINE_MAX_TOKENS,
        timeoutMs: BASELINE_TIMEOUT_MS,
        maxAttempts: BASELINE_MAX_ATTEMPTS,
        baselineResultRowLimit: BASELINE_RESULT_ROW_LIMIT,
      },
      dataset: {
        name: questionSet.name,
        version: questionSet.version,
        questionFileSha256,
        cases: questionSet.cases.length,
        answerableCases,
        clarificationCases: questionSet.cases.length - answerableCases,
      },
      ontology: {
        version: ontology.version,
        sha256: ontologySha256,
      },
      workspace: {
        id: runtime.id,
        name: runtime.name,
        sourceLabel: runtime.sourceLabel,
      },
      summary: comparison.summary as Phase4Summary,
      results: comparison.results,
    }

    const destination = resolve(options.out)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    const { results: _results, ...aggregate } = report
    console.log('\nSUMMARY')
    console.log(JSON.stringify(aggregate, null, 2))
    console.log(`wrote ${destination}`)
  } finally {
    baseline?.close()
    await manager.dispose()
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
