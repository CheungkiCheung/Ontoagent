import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HoldoutRunRecord } from '../domain/holdout.ts'
import type { DevRun, RecentAsk } from './types.ts'

export const PLATFORM_MEMORY_FILE = 'platform-memory.json'

export interface PlatformMemory {
  version: 1
  recentAsks: RecentAsk[]
  lastDevRun: DevRun | null
  lastHoldoutRun: HoldoutRunRecord | null
}

interface RuntimeMemorySource {
  recentAsks: RecentAsk[]
  lastDevRun: DevRun | null
  lastHoldoutRun: HoldoutRunRecord | null
  ctx: { ontology: { workspaceDir: string } }
}

function emptyMemory(): PlatformMemory {
  return { version: 1, recentAsks: [], lastDevRun: null, lastHoldoutRun: null }
}

function memoryFile(workspaceDir: string): string {
  return join(workspaceDir, PLATFORM_MEMORY_FILE)
}

function validAsk(value: unknown): value is RecentAsk {
  if (typeof value !== 'object' || value === null) return false
  const ask = value as Record<string, unknown>
  return (
    typeof ask.at === 'string' &&
    typeof ask.question === 'string' &&
    typeof ask.latencyMs === 'number' &&
    (ask.status === 'answered' || ask.status === 'needs-clarification' || ask.status === 'error')
  )
}

/**
 * Presentation state that is useful across restarts but is not part of the
 * immutable ontology. A bad file is ignored rather than blocking the workspace.
 */
export function loadPlatformMemory(workspaceDir: string): PlatformMemory {
  const file = memoryFile(workspaceDir)
  if (!existsSync(file)) return emptyMemory()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<PlatformMemory>
    return {
      version: 1,
      recentAsks: Array.isArray(raw.recentAsks) ? raw.recentAsks.filter(validAsk).slice(0, 8) : [],
      lastDevRun: raw.lastDevRun && typeof raw.lastDevRun === 'object' ? raw.lastDevRun : null,
      lastHoldoutRun:
        raw.lastHoldoutRun && typeof raw.lastHoldoutRun === 'object' ? raw.lastHoldoutRun : null,
    }
  } catch {
    console.warn(`Ignored an unreadable platform memory file at ${file}.`)
    return emptyMemory()
  }
}

export function savePlatformMemory(runtime: RuntimeMemorySource): void {
  const workspaceDir = runtime.ctx.ontology.workspaceDir
  const file = memoryFile(workspaceDir)
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  const memory: PlatformMemory = {
    version: 1,
    recentAsks: runtime.recentAsks.slice(0, 8),
    lastDevRun: runtime.lastDevRun,
    lastHoldoutRun: runtime.lastHoldoutRun,
  }
  writeFileSync(temporary, `${JSON.stringify(memory, null, 2)}\n`, 'utf8')
  renameSync(temporary, file)
}
