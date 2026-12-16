import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { EvalCase } from '../domain/evolution.ts'
import { sha256, stableStringify } from '../engine/digest.ts'
import type { EvalHistoryEntry } from './types.ts'

export const EVAL_HISTORY_FILE = 'eval-history.jsonl'
const MAX_LOADED_HISTORY = 500

export function evalSetHash(cases: EvalCase[]): string {
  return sha256(stableStringify(cases))
}

export function loadEvalHistory(workspaceDir: string): EvalHistoryEntry[] {
  const file = join(workspaceDir, EVAL_HISTORY_FILE)
  if (!existsSync(file)) return []
  const entries: EvalHistoryEntry[] = []
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line) as EvalHistoryEntry
        if (
          entry &&
          typeof entry.id === 'string' &&
          (entry.kind === 'dev' || entry.kind === 'holdout') &&
          typeof entry.at === 'string' &&
          typeof entry.ontologyVersion === 'string' &&
          typeof entry.total === 'number' &&
          typeof entry.passed === 'number' &&
          entry.config &&
          typeof entry.config.datasetHash === 'string'
        ) {
          entries.push(entry)
        }
      } catch {
        console.warn(`Ignored an unreadable evaluation history line in ${file}.`)
      }
    }
    return entries.slice(-MAX_LOADED_HISTORY)
  } catch (error) {
    console.warn(
      `Ignored an unreadable evaluation history file at ${file}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return []
  }
}

export function appendEvalHistory(workspaceDir: string, entry: EvalHistoryEntry): void {
  const file = join(workspaceDir, EVAL_HISTORY_FILE)
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
}
