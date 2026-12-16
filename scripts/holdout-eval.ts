import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Planner } from '../src/domain/query.ts'
import { HOLDOUT_SCORING_VERSION } from '../src/domain/holdout.ts'
import { deepSeekPlannerFromEnv, DEEPSEEK_PROMPT_VERSION } from '../src/adapters/deepseek-planner.ts'
import { loadHoldoutFile, evaluateHoldout } from '../src/engine/holdout.ts'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { bootDataAgentKernel } from '../src/kernel/index.ts'
import type { PlannerInfo } from '../src/platform/server.ts'

function argument(name: string): string | undefined {
  const prefix = `--${name}=`
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(prefix))
  if (index < 0) return undefined
  const value = process.argv[index]
  if (value === undefined) return undefined
  if (value === `--${name}`) return process.argv[index + 1]
  return value.slice(prefix.length)
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const envFile = join(repoRoot, '.env.local')
if (existsSync(envFile)) process.loadEnvFile(envFile)

const holdoutFile = argument('file') ?? process.env.ONTOAGENT_HOLDOUT_FILE
if (!holdoutFile) throw new Error('Set ONTOAGENT_HOLDOUT_FILE or pass --file=/path/to/holdout.json.')
const holdout = loadHoldoutFile(resolve(holdoutFile))
const dataDir = resolve(argument('data') ?? process.env.ONTOAGENT_DATA_DIR ?? join(repoRoot, '.ontoagent', 'platform'))
const databasePath = join(dataDir, 'commerce.sqlite')
const workspaceDir = join(dataDir, 'workspace')
if (!existsSync(databasePath)) throw new Error(`Database not found: ${databasePath}`)

let planner: Planner
let plannerInfo: PlannerInfo
if (argument('planner') !== 'lexical' && process.env.ONTOAGENT_PLANNER !== 'lexical' && process.env.DEEPSEEK_API_KEY?.trim()) {
  planner = deepSeekPlannerFromEnv(process.env)
  plannerInfo = {
    label: 'DeepSeek',
    model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-v4-pro',
    grounding: process.env.DEEPSEEK_METRIC_GROUNDING === 'semantic' ? 'semantic' : 'strict',
    thinking: process.env.DEEPSEEK_THINKING === 'enabled' ? 'enabled' : 'disabled',
  }
} else {
  planner = new LexicalPlanner()
  plannerInfo = { label: 'Lexical (offline)' }
}

function gitOutput(args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return undefined
  }
}

const ctx = await bootDataAgentKernel({
  workspaceDir,
  databasePath,
  cases: [],
  planner,
  now: () => new Date().toISOString(),
})

try {
  const current = ctx.ontology.requireCurrent()
  const evaluation = await evaluateHoldout(holdout.set.cases, (question) => ctx.agent.ask(question))
  const codeCommit = gitOutput(['rev-parse', 'HEAD']) ?? 'unknown'
  const dirty = Boolean(gitOutput(['status', '--porcelain']))
  const record = {
    evaluatedAt: evaluation.startedAt,
    code: { commit: codeCommit, dirty },
    holdout: {
      name: holdout.set.name,
      version: holdout.set.version,
      sha256: holdout.sha256,
      cases: holdout.set.cases.length,
      ...(holdout.set.createdAt ? { createdAt: holdout.set.createdAt } : {}),
    },
    ontologyVersion: current.version,
    planner: plannerInfo,
    scoringVersion: HOLDOUT_SCORING_VERSION,
    ...(plannerInfo.label === 'DeepSeek' ? { promptVersion: DEEPSEEK_PROMPT_VERSION } : {}),
    result: evaluation.summary,
  }
  console.log(JSON.stringify(record, null, 2))
  const output = argument('out')
  if (output) {
    const destination = resolve(output)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    console.log(`wrote ${destination}`)
  }
} finally {
  await ctx.fiber.dispose()
}
