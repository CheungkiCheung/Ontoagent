import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteSource } from '../src/adapters/sqlite-source.ts'
import type { EvalCase } from '../src/domain/evolution.ts'
import type { OntologyBody } from '../src/domain/ontology.ts'
import type { Planner } from '../src/domain/query.ts'
import type { SourceSnapshot } from '../src/domain/source.ts'
import { bootstrapOntology } from '../src/engine/bootstrap.ts'
import { commerceCases, commerceHints, seedCommerceDatabase } from '../src/examples/commerce.ts'
import { bootDataAgentKernel, type Context } from '../src/kernel/index.ts'

export const TEST_NOW = '2026-12-16T12:00:00.000Z'

export interface FixturePaths {
  dir: string
  databasePath: string
  workspaceDir: string
}

export function createPaths(dir?: string): FixturePaths {
  const root = dir ?? mkdtempSync(join(tmpdir(), 'ontoagent-test-'))
  return {
    dir: root,
    databasePath: join(root, 'commerce.sqlite'),
    workspaceDir: join(root, 'workspace'),
  }
}

export interface CommerceFixture {
  paths: FixturePaths
  source: SqliteSource
  snapshot: SourceSnapshot
  body: OntologyBody
  dispose(): void
}

export function loadCommerceFixture(): CommerceFixture {
  const paths = createPaths()
  seedCommerceDatabase(paths.databasePath)
  const source = new SqliteSource(paths.databasePath)
  const snapshot = source.snapshot()
  const { body } = bootstrapOntology(snapshot, commerceHints)
  return {
    paths,
    source,
    snapshot,
    body,
    dispose() {
      source.close()
      rmSync(paths.dir, { recursive: true, force: true })
    },
  }
}

export interface CommerceKernel {
  ctx: Context
  paths: FixturePaths
  body?: OntologyBody
}

export interface BootCommerceOptions {
  paths?: FixturePaths
  seed?: boolean
  publish?: boolean
  cases?: EvalCase[]
  planner?: Planner
}

export async function bootCommerce(options: BootCommerceOptions = {}): Promise<CommerceKernel> {
  const paths = options.paths ?? createPaths()
  if (options.seed !== false) seedCommerceDatabase(paths.databasePath)
  const ctx = await bootDataAgentKernel({
    workspaceDir: paths.workspaceDir,
    databasePath: paths.databasePath,
    cases: options.cases ?? commerceCases,
    now: () => TEST_NOW,
    ...(options.planner ? { planner: options.planner } : {}),
  })
  const kernel: CommerceKernel = { ctx, paths }
  if (options.publish !== false) {
    const snapshot = ctx.source.snapshot()
    const { body } = bootstrapOntology(snapshot, commerceHints)
    kernel.body = body
    ctx.ontology.publish(body, { reason: 'test bootstrap' })
  }
  return kernel
}

export async function stopCommerce(kernel: CommerceKernel): Promise<void> {
  await kernel.ctx.fiber.dispose()
  rmSync(kernel.paths.dir, { recursive: true, force: true })
}
