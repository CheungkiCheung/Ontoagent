import { existsSync, mkdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LoadedHoldout } from '../src/domain/holdout.ts'
import type { Planner } from '../src/domain/query.ts'
import { deepSeekPlannerFromEnv } from '../src/adapters/deepseek-planner.ts'
import { bootstrapOntology } from '../src/engine/bootstrap.ts'
import { loadHoldoutFile } from '../src/engine/holdout.ts'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { commerceCases, commerceHints, seedCommerceDatabase } from '../src/examples/commerce.ts'
import { bootDataAgentKernel } from '../src/kernel/index.ts'
import { startPlatformServer, type PlannerInfo } from '../src/platform/server.ts'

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

const dataDir = resolve(
  argument('data') ?? process.env.ONTOAGENT_DATA_DIR ?? join(repoRoot, '.ontoagent', 'platform'),
)
const workspaceDir = join(dataDir, 'workspace')
const databasePath = join(dataDir, 'commerce.sqlite')
mkdirSync(dataDir, { recursive: true })
if (!existsSync(databasePath)) seedCommerceDatabase(databasePath)

const plannerChoice = argument('planner') ?? process.env.ONTOAGENT_PLANNER ?? 'auto'
let planner: Planner
let plannerInfo: PlannerInfo
if (plannerChoice !== 'lexical' && process.env.DEEPSEEK_API_KEY?.trim()) {
  planner = deepSeekPlannerFromEnv(process.env)
  const thinking = process.env.DEEPSEEK_THINKING === 'enabled' ? 'enabled' : 'disabled'
  plannerInfo = {
    label: 'DeepSeek',
    model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-v4-pro',
    grounding: process.env.DEEPSEEK_METRIC_GROUNDING === 'semantic' ? 'semantic' : 'strict',
    thinking,
  }
} else {
  planner = new LexicalPlanner()
  plannerInfo = { label: 'Lexical (offline)' }
}

const now = () => new Date().toISOString()
const ctx = await bootDataAgentKernel({
  workspaceDir,
  databasePath,
  cases: commerceCases,
  planner,
  now,
})

let bootstrapped = false
if (!ctx.ontology.current) {
  const snapshot = ctx.source.snapshot()
  const { body, notes } = bootstrapOntology(snapshot, commerceHints)
  ctx.ontology.publish(body, { reason: 'Initial platform onboarding' })
  bootstrapped = true
  if (notes.length > 0) console.log(`Onboarding notes: ${notes.join(' ')}`)
}

const preferredSuggestions = ['revenue-by-region', 'top-products-by-units', 'revenue-east-china']
const suggestions = preferredSuggestions
  .map((id) => commerceCases.find((testCase) => testCase.id === id)?.question)
  .filter((question): question is string => Boolean(question))

const holdoutFile = argument('holdout-file') ?? process.env.ONTOAGENT_HOLDOUT_FILE
let holdout: LoadedHoldout | undefined
if (holdoutFile) {
  try {
    holdout = loadHoldoutFile(resolve(holdoutFile))
  } catch (error) {
    console.error(
      `Could not load the blind holdout: ${error instanceof Error ? error.message : String(error)}`,
    )
    await ctx.fiber.dispose()
    process.exit(1)
  }
  console.log(
    `Holdout: ${holdout.set.name} v${holdout.set.version}, ${holdout.set.cases.length} cases, sha256 ${holdout.sha256.slice(0, 16)}…`,
  )
}

const runtime = await startPlatformServer(ctx, {
  host: '127.0.0.1',
  port: Number(argument('port') ?? process.env.PORT ?? 4320),
  staticDir: join(repoRoot, 'dist', 'web'),
  cases: commerceCases,
  planner,
  plannerInfo,
  now,
  workspaceName: argument('workspace-name') ?? 'Commerce demo',
  sourceLabel: basename(databasePath),
  suggestions,
  ...(holdoutFile ? { holdout } : {}),
})

console.log(`OntoAgent platform: ${runtime.url}`)
console.log(`  workspace: ${workspaceDir}`)
console.log(`  source: ${databasePath}`)
console.log(`  ontology: ${ctx.ontology.current?.version ?? 'none'}${bootstrapped ? ' (bootstrapped)' : ''}`)
console.log(`  planner: ${plannerInfo.label}${plannerInfo.model ? ` ${plannerInfo.model}` : ''}`)
if (!existsSync(join(repoRoot, 'dist', 'web', 'index.html'))) {
  console.log('  web UI is not built yet. Run pnpm web:build first.')
}

let stopping = false
async function shutdown(): Promise<void> {
  if (stopping) return
  stopping = true
  await runtime.close()
  await ctx.fiber.dispose()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
