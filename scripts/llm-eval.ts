import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  DEEPSEEK_PROMPT_VERSION,
  deepSeekPlannerFromEnv,
  type DeepSeekPlannerTrace,
  type DeepSeekThinking,
  type DeepSeekReasoningEffort,
  type DeepSeekMetricGrounding,
} from '../src/adapters/deepseek-planner.ts'
import type { AskResult } from '../src/domain/agent.ts'
import type { EvalCase } from '../src/domain/evolution.ts'
import type { JsonScalar } from '../src/domain/ontology.ts'
import type { QueryPlan } from '../src/domain/query.ts'
import { bootstrapOntology } from '../src/engine/bootstrap.ts'
import { compareRows } from '../src/engine/evaluate.ts'
import { commerceCases, commerceHints, seedCommerceDatabase } from '../src/examples/commerce.ts'
import { bootDataAgentKernel } from '../src/kernel/index.ts'

interface CaseRun {
  round: number
  id: string
  question: string
  status: AskResult['status']
  code?: string
  pass: boolean
  elapsedMs: number
  attempts: number
  promptTokens: number
  completionTokens: number
  cachedPromptTokens: number
  actual?: Array<Record<string, JsonScalar>>
  plan?: QueryPlan
  detail?: string
}

function argument(name: string): string | undefined {
  const prefix = `--${name}=`
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(prefix))
  if (index < 0) return undefined
  const value = process.argv[index]
  if (value === undefined) return undefined
  if (value === `--${name}`) return process.argv[index + 1]
  return value.slice(prefix.length)
}

function numberArgument(name: string, fallback: number): number {
  const raw = argument(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 1) throw new Error(`--${name} must be a positive number`)
  return value
}

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!
}

function roundHundredths(value: number): number {
  return Math.round(value * 100) / 100
}

const model = argument('model') ?? process.env.DEEPSEEK_MODEL ?? 'deepseek-v4-pro'
const thinkingRaw = argument('thinking') ?? process.env.DEEPSEEK_THINKING ?? 'disabled'
if (thinkingRaw !== 'enabled' && thinkingRaw !== 'disabled') {
  throw new Error('--thinking must be enabled or disabled')
}
const thinking: DeepSeekThinking = thinkingRaw
const effortRaw = argument('effort') ?? process.env.DEEPSEEK_EFFORT ?? 'low'
if (effortRaw !== 'low' && effortRaw !== 'high' && effortRaw !== 'max') {
  throw new Error('--effort must be low, high or max')
}
const effort: DeepSeekReasoningEffort = effortRaw
const groundingRaw = argument('grounding') ?? process.env.DEEPSEEK_METRIC_GROUNDING ?? 'strict'
if (groundingRaw !== 'strict' && groundingRaw !== 'semantic') {
  throw new Error('--grounding must be strict or semantic')
}
const grounding: DeepSeekMetricGrounding = groundingRaw
const rounds = numberArgument('rounds', 1)
const outFile = argument('out')

const root = mkdtempSync(join(tmpdir(), 'ontoagent-llm-eval-'))
const databasePath = join(root, 'commerce.sqlite')
const workspaceDir = join(root, 'workspace')
seedCommerceDatabase(databasePath)

const traces: DeepSeekPlannerTrace[] = []
const planner = deepSeekPlannerFromEnv(process.env, {
  model,
  thinking,
  reasoningEffort: effort,
  metricGrounding: grounding,
  onTrace: (trace) => traces.push(trace),
})

const ctx = await bootDataAgentKernel({
  workspaceDir,
  databasePath,
  cases: commerceCases,
  planner,
  now: () => new Date().toISOString(),
})

const caseRuns: CaseRun[] = []
const startedAt = new Date().toISOString()
try {
  const snapshot = ctx.source.snapshot()
  const { body } = bootstrapOntology(snapshot, commerceHints)
  ctx.ontology.publish(body, { reason: 'llm-eval v1 from commerce fixture' })
  console.log(
    `model=${model} thinking=${thinking} effort=${thinking === 'enabled' ? effort : 'n/a'} grounding=${grounding} rounds=${rounds} cases=${commerceCases.length} prompt=${DEEPSEEK_PROMPT_VERSION}`,
  )

  for (let round = 1; round <= rounds; round++) {
    for (const testCase of commerceCases) {
      const traceStart = traces.length
      const started = performance.now()
      const result = await ctx.agent.ask(testCase.question)
      const elapsedMs = roundHundredths(performance.now() - started)
      const newTraces = traces.slice(traceStart)
      const usage = newTraces.reduce(
        (sum, trace) => {
          const consumed = trace.usage
          if (!consumed) return sum
          sum.promptTokens += consumed.promptTokens
          sum.completionTokens += consumed.completionTokens
          sum.cachedPromptTokens += consumed.cachedPromptTokens ?? 0
          return sum
        },
        { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
      )

      let pass = false
      let detail: string | undefined
      if (result.status === 'answered') {
        pass = compareRows(result.rows, testCase.expected ?? [], result.plan.orderBy !== undefined)
        if (!pass) detail = 'answered but rows differ from the golden result'
      } else if (result.status === 'needs-clarification') {
        detail = `${result.code}: ${result.message}`
      } else {
        detail = `${result.code}: ${result.message}`
      }
      caseRuns.push({
        round,
        id: testCase.id,
        question: testCase.question,
        status: result.status,
        ...(result.status === 'answered' ? {} : { code: result.code }),
        pass,
        elapsedMs,
        attempts: newTraces.length,
        ...usage,
        ...(result.status === 'answered' ? { actual: result.rows, plan: result.plan } : {}),
        ...(detail ? { detail } : {}),
      })
      console.log(
        `r${round} ${pass ? 'PASS' : 'FAIL'} ${testCase.id} ${result.status} ${elapsedMs}ms attempts=${newTraces.length}`,
      )
      if (!pass) console.log(`     ${detail ?? 'rows differ'}`)
    }
  }

  const attempts = traces.length
  const tokenTotals = traces.reduce(
    (sum, trace) => {
      sum.prompt += trace.usage?.promptTokens ?? 0
      sum.completion += trace.usage?.completionTokens ?? 0
      sum.cached += trace.usage?.cachedPromptTokens ?? 0
      sum.total += trace.usage?.totalTokens ?? 0
      return sum
    },
    { prompt: 0, completion: 0, cached: 0, total: 0 },
  )
  const elapsed = caseRuns.map((run) => run.elapsedMs)
  const passes = caseRuns.filter((run) => run.pass).length
  const summary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    model,
    thinking,
    reasoningEffort: thinking === 'enabled' ? effort : null,
    metricGrounding: grounding,
    promptVersion: DEEPSEEK_PROMPT_VERSION,
    sample: { now: 'system clock at request time', ontologyVersion: 'v1' },
    rounds,
    cases: commerceCases.length,
    runs: caseRuns.length,
    passes,
    accuracy: roundHundredths(passes / caseRuns.length),
    answered: caseRuns.filter((run) => run.status === 'answered').length,
    clarifications: caseRuns.filter((run) => run.status === 'needs-clarification').length,
    errors: caseRuns.filter((run) => run.status === 'error').length,
    plannerAttempts: attempts,
    tokenTotals,
    latencyMs: {
      p50: percentile(elapsed, 0.5),
      p95: percentile(elapsed, 0.95),
      min: Math.min(...elapsed),
      max: Math.max(...elapsed),
    },
    caseRuns,
  }
  console.log('\nSUMMARY')
  console.log(JSON.stringify({ ...summary, caseRuns: undefined }, null, 2))
  if (outFile) {
    writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
    console.log(`wrote ${outFile}`)
  }
} finally {
  await ctx.fiber.dispose()
  rmSync(root, { recursive: true, force: true })
}
