import { Context } from '@deepseek-ai/cordis'
import type { EvalCase } from '../domain/evolution.ts'
import type { Planner } from '../domain/query.ts'
import {
  DataAgentService,
  EvolutionService,
  OntologyService,
  SqliteSourceService,
} from './services.ts'

export * from './services.ts'

export interface KernelConfig {
  workspaceDir: string
  databasePath: string
  cases?: EvalCase[]
  planner?: Planner
  now?: () => string
}

/**
 * Boot the product's own Cordis application. This is not a DSH plugin: the
 * repository owns the root Context and every service in it.
 */
export async function bootDataAgentKernel(config: KernelConfig): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(OntologyService, { workspaceDir: config.workspaceDir })
  await ctx.plugin(SqliteSourceService, { databasePath: config.databasePath })
  await ctx.plugin(DataAgentService, {
    ...(config.planner ? { planner: config.planner } : {}),
    ...(config.now ? { now: config.now } : {}),
  })
  await ctx.plugin(EvolutionService, {
    cases: config.cases ?? [],
    ...(config.planner ? { planner: config.planner } : {}),
    ...(config.now ? { now: config.now } : {}),
  })
  return ctx
}

export { Context }
