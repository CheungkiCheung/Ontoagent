import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Ontology } from '../domain/ontology.ts'
import type { CandidateRecord, LedgerEntry } from '../domain/evolution.ts'

function assertVersion(version: string): void {
  if (!/^v\d+$/.test(version)) throw new Error(`Invalid ontology version: ${version}`)
}

/**
 * File-backed state for one tenant. Ontology versions are immutable files and
 * the ledger is append-only. One kernel process owns a workspace.
 */
export class FileWorkspace {
  readonly root: string

  constructor(root: string) {
    this.root = resolve(root)
  }

  private get ontologyDir(): string {
    return join(this.root, 'ontology')
  }

  private get stateFile(): string {
    return join(this.root, 'state.json')
  }

  private get ledgerFile(): string {
    return join(this.root, 'ledger.jsonl')
  }

  private get candidatesDir(): string {
    return join(this.root, 'candidates')
  }

  private ensure(): void {
    mkdirSync(this.ontologyDir, { recursive: true })
  }

  private writeJsonAtomic(file: string, value: unknown): void {
    mkdirSync(dirname(file), { recursive: true })
    const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(temporary, file)
  }

  getActiveVersion(): string | undefined {
    if (!existsSync(this.stateFile)) return undefined
    const state = JSON.parse(readFileSync(this.stateFile, 'utf8')) as { active?: string }
    if (!state.active) return undefined
    assertVersion(state.active)
    return state.active
  }

  loadActive(): Ontology | undefined {
    const version = this.getActiveVersion()
    return version ? this.loadVersion(version) : undefined
  }

  saveOntology(ontology: Ontology): void {
    assertVersion(ontology.version)
    this.writeJsonAtomic(join(this.ontologyDir, `${ontology.version}.json`), ontology)
  }

  setActive(version: string): void {
    assertVersion(version)
    this.writeJsonAtomic(this.stateFile, { active: version })
  }

  loadVersion(version: string): Ontology | undefined {
    assertVersion(version)
    const file = join(this.ontologyDir, `${version}.json`)
    if (!existsSync(file)) return undefined
    return JSON.parse(readFileSync(file, 'utf8')) as Ontology
  }

  listVersions(): string[] {
    if (!existsSync(this.ontologyDir)) return []
    return readdirSync(this.ontologyDir)
      .filter((name) => /^v\d+\.json$/.test(name))
      .map((name) => name.slice(0, -'.json'.length))
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
  }

  appendLedger(entry: { type: string; at?: string; [key: string]: unknown }): LedgerEntry {
    this.ensure()
    const { at, ...rest } = entry
    const row: LedgerEntry = { at: at ?? new Date().toISOString(), ...rest }
    appendFileSync(this.ledgerFile, `${JSON.stringify(row)}\n`, 'utf8')
    return row
  }

  readLedger(): LedgerEntry[] {
    if (!existsSync(this.ledgerFile)) return []
    return readFileSync(this.ledgerFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LedgerEntry)
  }

  saveCandidate(candidate: CandidateRecord): void {
    if (!/^c-[0-9a-f]{12}(?:-\d+)?$/.test(candidate.id)) {
      throw new Error(`Invalid candidate id: ${candidate.id}`)
    }
    this.writeJsonAtomic(join(this.candidatesDir, `${candidate.id}.json`), candidate)
  }

  loadCandidate(candidateId: string): CandidateRecord | undefined {
    if (!/^c-[0-9a-f]{12}(?:-\d+)?$/.test(candidateId)) return undefined
    const file = join(this.candidatesDir, `${candidateId}.json`)
    if (!existsSync(file)) return undefined
    return JSON.parse(readFileSync(file, 'utf8')) as CandidateRecord
  }

  listCandidates(): CandidateRecord[] {
    if (!existsSync(this.candidatesDir)) return []
    return readdirSync(this.candidatesDir)
      .filter((name) => /^c-[0-9a-f]{12}(?:-\d+)?\.json$/.test(name))
      .map((name) => JSON.parse(readFileSync(join(this.candidatesDir, name), 'utf8')) as CandidateRecord)
  }
}
